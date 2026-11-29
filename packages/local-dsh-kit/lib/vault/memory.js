// 重点记忆 — 用户挑一条信息记下来，之后每个新对话都能看到。
//
// 两条腿：
//   1. 记忆是一份 JSON（<dsh-go>/chat-vault-memory.json），跟着网盘走，
//      所以每台设备拿到的是同一份（和对话备份同一个网盘账号、同一个文件夹）。
//   2. 生效方式是写进 DSH 自己的全局指令文件 ~/.agents/AGENTS.md 里一段带标记的
//      区块：引擎在每个新对话开头都会读它，于是模型在哪儿都「记得」。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { dshHome } from './vault.js'
import { ensureDirs, getFile, putFile } from './sync.js'

const BLOCK_BEGIN = '<!-- dsh-go:memory:begin -->'
const BLOCK_END = '<!-- dsh-go:memory:end -->'
const MAX_FACTS = 40
const MAX_FACT_CHARS = 300
const MAX_BLOCK_CHARS = 6000
const TOMBSTONE_DAYS = 60

/** 全局指令根：引擎默认读 ~/.agents/AGENTS.md（DSH_AGENTS_HOME 可覆盖）。 */
export function agentsHome() {
  const fromEnv = process.env.DSH_AGENTS_HOME
  if (typeof fromEnv === 'string' && fromEnv !== '') return fromEnv
  return path.join(os.homedir(), '.agents')
}

export const instructionFile = () => path.join(agentsHome(), 'AGENTS.md')
export const storeFile = () => path.join(dshHome(), 'dsh-go', 'chat-vault-memory.json')
export const REMOTE_FILE = 'memory/facts.json'

const empty = () => ({ version: 1, updatedAt: 0, facts: {} })

export function readMemory() {
  try {
    const raw = JSON.parse(fs.readFileSync(storeFile(), 'utf8'))
    if (raw === null || typeof raw !== 'object' || raw.facts === null || typeof raw.facts !== 'object') return empty()
    return { version: 1, updatedAt: Number(raw.updatedAt) || 0, facts: raw.facts }
  } catch {
    return empty()
  }
}

export function writeMemory(memory) {
  const next = { version: 1, updatedAt: Date.now(), facts: memory.facts }
  fs.mkdirSync(path.dirname(storeFile()), { recursive: true })
  fs.writeFileSync(storeFile(), `${JSON.stringify(next, null, 2)}\n`, 'utf8')
  return next
}

export function listFacts(memory = readMemory()) {
  return Object.values(memory.facts)
    .filter((fact) => fact?.removed !== true && typeof fact?.text === 'string')
    .sort((a, b) => (Number(b.createdAt) || 0) - (Number(a.createdAt) || 0))
}

const clean = (text) => String(text ?? '').replace(/\s+/g, ' ').trim()

const oneLine = (text, limit) => {
  const flat = clean(text)
  return flat.length > limit ? `${flat.slice(0, limit - 1)}…` : flat
}

const newId = () => `m-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`

/**
 * 记住一条信息。同一句话再记一次只更新时间，不重复堆积。
 * `source` 只是来路（哪条对话的哪条消息），方便以后回看。
 */
export function remember(text, source = {}) {
  const body = clean(text).slice(0, MAX_FACT_CHARS)
  if (body === '') throw new Error('没有可以记住的内容')
  const memory = readMemory()
  const same = Object.values(memory.facts).find((fact) => fact?.removed !== true && fact?.text === body)
  const at = Date.now()
  const fact =
    same !== undefined
      ? { ...same, updatedAt: at }
      : {
          id: newId(),
          text: body,
          title: oneLine(body, 42),
          source: {
            sessionId: typeof source.sessionId === 'string' ? source.sessionId : undefined,
            messageId: typeof source.messageId === 'string' ? source.messageId : undefined,
            cwd: typeof source.cwd === 'string' ? source.cwd : undefined,
          },
          createdAt: at,
          updatedAt: at,
        }
  memory.facts[fact.id] = fact
  writeMemory(memory)
  applyInstructionBlock(memory)
  return fact
}

/** 忘掉一条：留个墓碑，别的设备同步时才知道是主动取消的。 */
export function forget(id) {
  const memory = readMemory()
  const fact = memory.facts[id]
  if (fact === undefined || fact.removed === true) return false
  memory.facts[id] = { ...fact, removed: true, updatedAt: Date.now() }
  writeMemory(memory)
  applyInstructionBlock(memory)
  return true
}

/* ── 注入：写全局指令文件 ─────────────────────────────────────────────── */

function blockText(memory) {
  const facts = listFacts(memory)
  if (facts.length === 0) return ''
  const head = [
    BLOCK_BEGIN,
    '## 重点记忆（用户指定 · 跨设备）',
    '',
    '下面是用户明确要求记住的信息，由「对话随身带」插件维护。把它们当作长期事实与偏好：相关时优先参考；与用户当前的说法冲突时，以用户最新的说法为准；不确定就说不确定，不要编造细节。',
    '',
  ]
  const lines = [...head]
  let used = head.join('\n').length
  let kept = 0
  for (const fact of facts) {
    if (kept >= MAX_FACTS) break
    const when = new Date(Number(fact.createdAt) || Date.now())
    const date = `${when.getFullYear()}-${String(when.getMonth() + 1).padStart(2, '0')}-${String(when.getDate()).padStart(2, '0')}`
    const line = `- ${date}：${oneLine(fact.text, MAX_FACT_CHARS)}`
    if (used + line.length > MAX_BLOCK_CHARS) break
    lines.push(line)
    used += line.length
    kept += 1
  }
  if (kept === 0) return ''
  lines.push('', '（这一段由插件自动维护，手动改动会在下次记住或同步时被覆盖。）', BLOCK_END)
  return lines.join('\n')
}

/** 只替换自己那一段，文件里其他指令原样保留。 */
export function applyInstructionBlock(memory = readMemory()) {
  const file = instructionFile()
  const block = blockText(memory)
  let existing = ''
  try {
    existing = fs.readFileSync(file, 'utf8')
  } catch {}

  const begin = existing.indexOf(BLOCK_BEGIN)
  const end = existing.indexOf(BLOCK_END)
  let base = existing
  if (begin >= 0 && end > begin) base = `${existing.slice(0, begin)}${existing.slice(end + BLOCK_END.length)}`
  else if (begin >= 0) base = existing.slice(0, begin)
  base = base.replace(/\n{3,}/g, '\n\n').trim()

  if (block === '') {
    if (existing === '') return { facts: 0, file }
    try {
      if (base === '') fs.rmSync(file, { force: true })
      else fs.writeFileSync(file, `${base}\n`, 'utf8')
    } catch {}
    return { facts: 0, file }
  }

  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, base === '' ? `${block}\n` : `${base}\n\n${block}\n`, 'utf8')
  } catch {
    return { facts: 0, file, error: true }
  }
  return { facts: listFacts(memory).length, file }
}

/* ── 跨设备 ───────────────────────────────────────────────────────────── */

export function mergeMemory(local, remote) {
  const merged = { version: 1, facts: { ...local.facts } }
  for (const [id, fact] of Object.entries(remote?.facts ?? {})) {
    if (fact === null || typeof fact !== 'object') continue
    const mine = merged.facts[id]
    if (mine === undefined || (Number(fact.updatedAt) || 0) > (Number(mine.updatedAt) || 0)) merged.facts[id] = fact
  }
  const cutoff = Date.now() - TOMBSTONE_DAYS * 24 * 60 * 60 * 1000
  for (const [id, fact] of Object.entries(merged.facts)) {
    if (fact?.removed === true && (Number(fact.updatedAt) || 0) < cutoff) delete merged.facts[id]
  }
  return { version: 1, updatedAt: Math.max(Number(local.updatedAt) || 0, Number(remote?.updatedAt) || 0), facts: merged.facts }
}

/** 拉云端 → 合并 → 写回本地 → 重新注入 → 推回云端。 */
export async function syncMemory(config) {
  await ensureDirs(config, 'memory')
  let remote
  try {
    remote = JSON.parse((await getFile(config, REMOTE_FILE)).toString('utf8'))
  } catch {
    remote = undefined
  }
  const local = readMemory()
  const before = listFacts(local).length
  const merged = mergeMemory(local, remote ?? { facts: {} })
  writeMemory(merged)
  applyInstructionBlock(merged)
  await putFile(config, REMOTE_FILE, Buffer.from(JSON.stringify(merged, null, 2), 'utf8'))
  const after = listFacts(merged).length
  return { before, after, added: Math.max(0, after - before), total: after }
}
