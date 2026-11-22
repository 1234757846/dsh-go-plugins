// Model + account + plugin transfer for local-chat-vault.
//
// What travels:
//   1. the profile patch entries that define providers, models and the default
//      route (this is where the WorkBuddy API 网址 lives: baseURL)
//   2. the API keys those providers point at, and the DeepSeek account tokens
//   3. WorkBuddy's account id and check-in marker
//   4. the local plugin folders themselves (WorkBuddy gateway plugin, this one)
//   5. the profile's bundle list entry for those plugins
//
// Merging is line-based for YAML so unrelated settings stay exactly as they are,
// and the result is parsed before it is written; the old file is kept as
// .bak-<timestamp>. The browser session grant is deliberately not carried.
import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { dshHome } from './vault.js'
import { ensureDirs, getFile, putFile } from './sync.js'

const require = createRequire(import.meta.url)
let YAML
function yaml() {
  YAML ??= require('../vendor/yaml/index.js')
  return YAML
}

export const REMOTE_ACCOUNT = 'account/dsh-account.json'

export const PLUGIN_NAMES = ['local-chat-vault', 'local-workbuddy']

const credsFile = () => path.join(dshHome(), '.credentials.yaml')
const patchFile = () => path.join(dshHome(), 'profiles', 'web', 'cordis.patch.yml')
const profilePackage = () => path.join(dshHome(), 'profiles', 'web', 'package.json')
const pluginsRoot = () => path.join(dshHome(), 'dsh-go', 'plugins')
const workbuddyAccountFile = () => path.join(dshHome(), 'dsh-go', 'workbuddy-account.json')
const workbuddyCheckinFile = () => path.join(dshHome(), 'dsh-go', 'workbuddy-checkin.json')
export const installScript = () => path.join(dshHome(), 'dsh-go', 'chat-vault-install.sh')

/** Profile entries that describe providers, models and the default route. */
const PATCH_IDS = ['agent-default-model', 'llm-pi-ai', 'subagent-model-selection-settings']
/** Account grants worth carrying; the browser session grant is device-bound. */
const RECORD_KEYS = ['deepseek-account-platform/default', 'deepseek-account-platform/device']

const readText = (file) => {
  try {
    return fs.readFileSync(file, 'utf8')
  } catch {
    return undefined
  }
}

const readJson = (file) => {
  const text = readText(file)
  if (text === undefined) return undefined
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

/* ── line-based block surgery ─────────────────────────────────────────── */

const blockEnd = (lines, start) => {
  for (let index = start + 1; index < lines.length; index += 1) {
    const line = lines[index]
    if (line.trim() === '') continue
    if (!/^\s/.test(line)) return index
  }
  return lines.length
}

function sectionRange(lines, header) {
  const start = lines.findIndex((line) => line === `${header}:` || line.startsWith(`${header}:`))
  if (start < 0) return undefined
  return { start, end: blockEnd(lines, start) }
}

function entryRange(lines, from, to, key, indent = 2) {
  const pad = ' '.repeat(indent)
  const start = lines.findIndex((line, index) => index > from && index < to && line.startsWith(`${pad}${key}:`))
  if (start < 0) return undefined
  let end = start + 1
  const deeper = ' '.repeat(indent + 1)
  while (end < to) {
    const line = lines[end]
    if (line.trim() === '') {
      end += 1
      continue
    }
    if (!line.startsWith(deeper)) break
    end += 1
  }
  return { start, end }
}

function patchEntryRange(lines, id) {
  const start = lines.findIndex((line) => line.startsWith(`- id: ${id}`))
  if (start < 0) return undefined
  let end = start + 1
  while (end < lines.length && !lines[end].startsWith('- ')) end += 1
  return { start, end }
}

const trimTrailingBlanks = (block) => {
  const out = [...block]
  while (out.length > 0 && out[out.length - 1].trim() === '') out.pop()
  return out
}

function mergeSectionEntry(current, incoming, header, key) {
  const incomingLines = incoming.split('\n')
  const incomingSection = sectionRange(incomingLines, header)
  if (incomingSection === undefined) return current
  const incomingEntry = entryRange(incomingLines, incomingSection.start, incomingSection.end, key)
  if (incomingEntry === undefined) return current
  const block = trimTrailingBlanks(incomingLines.slice(incomingEntry.start, incomingEntry.end))

  const lines = current.split('\n')
  const section = sectionRange(lines, header)
  if (section === undefined) {
    if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
    lines.push(`${header}:`, ...block, '')
    return lines.join('\n')
  }
  const entry = entryRange(lines, section.start, section.end, key)
  if (entry !== undefined) lines.splice(entry.start, entry.end - entry.start, ...block)
  else lines.splice(section.end, 0, ...block)
  return lines.join('\n')
}

function mergePatchEntry(current, incoming, id) {
  const incomingLines = incoming.split('\n')
  const incomingRange = patchEntryRange(incomingLines, id)
  if (incomingRange === undefined) return current
  const block = trimTrailingBlanks(incomingLines.slice(incomingRange.start, incomingRange.end))

  const lines = current.split('\n')
  const range = patchEntryRange(lines, id)
  if (range !== undefined) {
    const tail = range.end < lines.length ? [''] : []
    lines.splice(range.start, range.end - range.start, ...block, ...tail)
    return lines.join('\n')
  }
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
  lines.push(...block, '')
  return lines.join('\n')
}

const validYaml = (text) => {
  try {
    yaml().parse(text)
    return true
  } catch {
    return false
  }
}

/* ── plugins ──────────────────────────────────────────────────────────── */

const SKIP_DIRS = new Set(['node_modules', '.git', '.cache', 'coverage'])
const MAX_FILE = 4 * 1024 * 1024

function walk(dir, prefix, files) {
  let entries = []
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of entries) {
    if (entry.name.startsWith('.') || SKIP_DIRS.has(entry.name)) continue
    const full = path.join(dir, entry.name)
    const rel = prefix === '' ? entry.name : `${prefix}/${entry.name}`
    if (entry.isDirectory()) {
      walk(full, rel, files)
      continue
    }
    if (!entry.isFile()) continue
    try {
      const stat = fs.statSync(full)
      if (stat.size > MAX_FILE) continue
      files[rel] = fs.readFileSync(full).toString('base64')
    } catch {}
  }
}

function collectPlugins() {
  const out = []
  for (const name of PLUGIN_NAMES) {
    const dir = path.join(pluginsRoot(), name)
    if (!fs.existsSync(dir)) continue
    const files = {}
    walk(dir, '', files)
    if (Object.keys(files).length === 0) continue
    out.push({ name, files })
  }
  return out
}

/* ── snapshot ─────────────────────────────────────────────────────────── */

export function summary() {
  const text = readText(patchFile())
  if (text === undefined) return { providers: [], defaultModel: '', models: 0 }
  let entries = []
  try {
    entries = yaml().parse(text) ?? []
  } catch {
    return { providers: [], defaultModel: '', models: 0 }
  }
  const providers = []
  let models = 0
  for (const entry of entries) {
    const config = entry?.config
    if (config?.providers === null || typeof config?.providers !== 'object') continue
    for (const [id, provider] of Object.entries(config.providers)) {
      const list = Array.isArray(provider?.models) ? provider.models : []
      models += list.length
      providers.push({
        id,
        name: typeof provider?.displayName === 'string' ? provider.displayName : id,
        baseURL: typeof provider?.baseURL === 'string' ? provider.baseURL : '',
        keyRef: typeof provider?.apiKeyEnv === 'string' ? provider.apiKeyEnv : '',
        models: list.length,
      })
    }
  }
  const defaults = entries.find((entry) => entry?.id === 'agent-default-model')?.config
  return {
    providers,
    models,
    defaultModel:
      typeof defaults?.provider === 'string' && typeof defaults?.model === 'string'
        ? `${defaults.provider} / ${defaults.model}`
        : '',
  }
}

/** Can this device reach the WorkBuddy gateway the profile points at? */
export async function pingGateway(timeoutMs = 6000) {
  const view = summary()
  const provider = view.providers.find((item) => item.id === 'workbuddy')
  if (provider === undefined) return { ok: false, reason: 'no-provider' }
  const base = provider.baseURL.replace(/\/+$/, '')
  let key = ''
  const text = readText(credsFile()) ?? ''
  const hit = new RegExp(`^\\s*${provider.keyRef}:\\s*(\\S+)\\s*$`, 'm').exec(text)
  if (hit !== null) key = hit[1]
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const response = await fetch(`${base}/models`, {
      headers: key === '' ? {} : { authorization: `Bearer ${key}` },
      signal: controller.signal,
    })
    if (response.status === 401 || response.status === 403) return { ok: false, reason: 'key', base }
    if (!response.ok) return { ok: false, reason: `http-${response.status}`, base }
    const body = await response.json().catch(() => undefined)
    const models = Array.isArray(body?.data) ? body.data.length : undefined
    return { ok: true, base, models }
  } catch {
    return { ok: false, reason: 'unreachable', base }
  } finally {
    clearTimeout(timer)
  }
}

/** Point the workbuddy provider at another address (same port on another host, say). */
export function setWorkbuddyBaseURL(url) {
  const file = patchFile()
  const text = readText(file)
  if (text === undefined) throw new Error('这台设备上还没有模型配置')
  const lines = text.split('\n')
  const entry = patchEntryRange(lines, 'llm-pi-ai')
  if (entry === undefined) throw new Error('配置里没有模型供应商那一项')
  let index = -1
  for (let cursor = entry.start; cursor < entry.end; cursor += 1) {
    if (lines[cursor].trim() === 'workbuddy:') {
      const indent = lines[cursor].length - lines[cursor].trimStart().length
      for (let inner = cursor + 1; inner < entry.end; inner += 1) {
        const line = lines[inner]
        const pad = line.length - line.trimStart().length
        if (line.trim() !== '' && pad <= indent) break
        if (/^\s*baseURL:/.test(line)) {
          index = inner
          break
        }
      }
      break
    }
  }
  if (index < 0) throw new Error('WorkBuddy 那一项里没有 baseURL')
  lines[index] = lines[index].replace(/baseURL:\s*\S+/, `baseURL: ${url}`)
  const merged = lines.join('\n')
  if (!validYaml(merged)) throw new Error('改完格式不对，已放弃（原文件没动）')
  backup(file)
  fs.writeFileSync(file, merged)
  return url
}

export function collect() {
  const credentials = readText(credsFile())
  const patch = readText(patchFile())
  if (credentials === undefined && patch === undefined) throw new Error('这台设备上还没有可导出的模型配置')
  return {
    version: 2,
    at: Date.now(),
    credentials,
    patch,
    profile: readText(profilePackage()),
    plugins: collectPlugins(),
    workbuddy: {
      account: readJson(workbuddyAccountFile()),
      checkin: readJson(workbuddyCheckinFile()),
      baseURL: summary().providers.find((provider) => provider.id === 'workbuddy')?.baseURL,
    },
  }
}

export async function upload(config) {
  const bundle = collect()
  await ensureDirs(config, 'account')
  await putFile(config, REMOTE_ACCOUNT, Buffer.from(JSON.stringify(bundle), 'utf8'))
  return bundle
}

const backup = (file) => {
  try {
    if (!fs.existsSync(file)) return undefined
    const target = `${file}.bak-${Date.now()}`
    fs.copyFileSync(file, target)
    return target
  } catch {
    return undefined
  }
}

const writeInstallScript = (names) => {
  const file = installScript()
  const lines = [
    '#!/bin/sh',
    '# Written by 对话随身带 after restoring model / account settings.',
    '# Links the local plugins into the web profile; rerun it any time.',
    'set -e',
  ]
  for (const name of names) {
    lines.push(`dsh plugin --profile web add "${path.join(pluginsRoot(), name)}"`)
  }
  lines.push('echo "插件已装好，去 App 的「引擎」页重启一次生效。"', '')
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, lines.join('\n'), { encoding: 'utf8', mode: 0o755 })
  try {
    fs.chmodSync(file, 0o755)
  } catch {}
  return file
}

/** Merge the remote model / account / plugin bundle into this device. */
export async function restore(config) {
  const raw = JSON.parse((await getFile(config, REMOTE_ACCOUNT)).toString('utf8'))
  if (raw === null || typeof raw !== 'object') throw new Error('云端那份配置读不出来')

  const written = []
  let skipped = 0

  // 1. API keys and account grants.
  if (typeof raw.credentials === 'string' && raw.credentials.trim() !== '') {
    const file = credsFile()
    const text = readText(file)
    if (text === undefined) {
      fs.mkdirSync(path.dirname(file), { recursive: true })
      fs.writeFileSync(file, raw.credentials, { mode: 0o600 })
      written.push(file)
    } else {
      let merged = text
      const incomingLines = raw.credentials.split('\n')
      const refsSection = sectionRange(incomingLines, 'refs')
      if (refsSection !== undefined) {
        for (let index = refsSection.start + 1; index < refsSection.end; index += 1) {
          const match = /^  ([A-Za-z0-9_.@/-]+):/.exec(incomingLines[index])
          if (match === null) continue
          merged = mergeSectionEntry(merged, raw.credentials, 'refs', match[1])
        }
      }
      for (const key of RECORD_KEYS) {
        if (raw.credentials.includes(`  ${key}:`)) merged = mergeSectionEntry(merged, raw.credentials, 'records', key)
      }
      if (!validYaml(merged)) throw new Error('合并后的凭据格式不对，已放弃（原文件没动）')
      if (merged !== text) {
        backup(file)
        fs.writeFileSync(file, merged, { mode: 0o600 })
        written.push(file)
      } else skipped += 1
    }
  }

  // 2. Provider / model entries in the profile patch list (WorkBuddy 的 API 网址就在里面).
  if (typeof raw.patch === 'string' && raw.patch.trim() !== '') {
    const file = patchFile()
    const text = readText(file)
    if (text === undefined) {
      fs.mkdirSync(path.dirname(file), { recursive: true })
      fs.writeFileSync(file, raw.patch)
      written.push(file)
    } else {
      let merged = text
      for (const id of PATCH_IDS) merged = mergePatchEntry(merged, raw.patch, id)
      if (!validYaml(merged)) throw new Error('合并后的模型配置格式不对，已放弃（原文件没动）')
      if (merged !== text) {
        backup(file)
        fs.writeFileSync(file, merged)
        written.push(file)
      } else skipped += 1
    }
  }

  // 3. Plugin folders, then the profile bundle list that makes the engine load them.
  const pluginNames = []
  if (Array.isArray(raw.plugins)) {
    for (const plugin of raw.plugins) {
      if (plugin === null || typeof plugin !== 'object') continue
      const name = typeof plugin.name === 'string' ? plugin.name : ''
      if (!/^local-[a-z0-9-]+$/.test(name) || plugin.files === null || typeof plugin.files !== 'object') continue
      const dir = path.join(pluginsRoot(), name)
      fs.mkdirSync(dir, { recursive: true })
      for (const [rel, base64] of Object.entries(plugin.files)) {
        if (typeof base64 !== 'string' || rel.includes('..')) continue
        const full = path.join(dir, rel)
        fs.mkdirSync(path.dirname(full), { recursive: true })
        fs.writeFileSync(full, Buffer.from(base64, 'base64'))
      }
      pluginNames.push(name)
    }
    if (pluginNames.length > 0) writeInstallScript(pluginNames)
  }

  if (typeof raw.profile === 'string' && raw.profile.trim() !== '') {
    const file = profilePackage()
    const current = readText(file)
    if (current === undefined) {
      fs.mkdirSync(path.dirname(file), { recursive: true })
      fs.writeFileSync(file, raw.profile)
      written.push(file)
    } else {
      try {
        const incoming = JSON.parse(raw.profile)
        const local = JSON.parse(current)
        const bundles = local?.dsh?.profile?.bundles
        const extra = incoming?.dsh?.profile?.bundles
        if (Array.isArray(bundles) && Array.isArray(extra)) {
          let added = 0
          for (const name of extra) {
            if (typeof name !== 'string') continue
            if (!/^local-/.test(name)) continue
            if (bundles.includes(name)) continue
            bundles.push(name)
            added += 1
          }
          if (added > 0) {
            backup(file)
            fs.writeFileSync(file, `${JSON.stringify(local, null, 2)}\n`)
            written.push(file)
          } else skipped += 1
        }
      } catch {}
    }
  }

  // 4. WorkBuddy account id and check-in marker.
  const account = raw.workbuddy?.account
  if (account !== null && typeof account === 'object') {
    const file = workbuddyAccountFile()
    backup(file)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, `${JSON.stringify(account)}\n`)
    written.push(file)
  }
  const checkin = raw.workbuddy?.checkin
  if (checkin !== null && typeof checkin === 'object') {
    const file = workbuddyCheckinFile()
    backup(file)
    fs.writeFileSync(file, `${JSON.stringify(checkin)}\n`)
    written.push(file)
  }

  return {
    written,
    skipped,
    plugins: pluginNames,
    baseURL: typeof raw.workbuddy?.baseURL === 'string' ? raw.workbuddy.baseURL : '',
    script: pluginNames.length > 0 ? installScript() : undefined,
    at: typeof raw.at === 'number' ? raw.at : undefined,
  }
}
