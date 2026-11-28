// 桥接状态落盘：开关、端口、每个浏览器安装的令牌（只存哈希）。
import fs from 'node:fs'
import path from 'node:path'
import { createHash, randomBytes, randomInt } from 'node:crypto'

export const DEFAULT_PORT = 8790
export const DATA_DIR_NAME = 'browser-bridge'

/** 配对码字母表：去掉 0/O/1/I 这类容易读错的字符。 */
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'

export function dataDir(home) {
  return path.join(home, 'dsh-go', DATA_DIR_NAME)
}

export function defaultState() {
  return { v: 1, enabled: false, port: DEFAULT_PORT, tokens: [], updatedAt: 0 }
}

export function statePath(home) {
  return path.join(dataDir(home), 'state.json')
}

export function loadState(home) {
  const file = statePath(home)
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
    return normalize(parsed)
  } catch {
    return defaultState()
  }
}

function normalize(raw) {
  const state = defaultState()
  if (raw === null || typeof raw !== 'object') return state
  state.enabled = raw.enabled === true
  const port = Number(raw.port)
  state.port = Number.isInteger(port) && port >= 1024 && port <= 65535 ? port : DEFAULT_PORT
  state.updatedAt = Number.isFinite(raw.updatedAt) ? raw.updatedAt : 0
  if (Array.isArray(raw.tokens)) {
    for (const entry of raw.tokens) {
      if (entry === null || typeof entry !== 'object') continue
      if (typeof entry.id !== 'string' || typeof entry.hash !== 'string') continue
      state.tokens.push({
        id: entry.id,
        label: typeof entry.label === 'string' ? entry.label.slice(0, 60) : '浏览器',
        browser: typeof entry.browser === 'string' ? entry.browser.slice(0, 20) : 'unknown',
        hash: entry.hash,
        createdAt: Number(entry.createdAt) || 0,
        lastSeenAt: Number(entry.lastSeenAt) || 0,
        revokedAt: Number(entry.revokedAt) || 0,
      })
    }
  }
  return state
}

export function saveState(home, state) {
  const dir = dataDir(home)
  fs.mkdirSync(dir, { recursive: true })
  state.updatedAt = Date.now()
  const file = statePath(home)
  const temp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(temp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 })
  fs.renameSync(temp, file)
}

export function hashToken(token) {
  return createHash('sha256').update(String(token)).digest('hex')
}

export function newToken() {
  return `bb_${randomBytes(24).toString('hex')}`
}

export function newPairCode() {
  let code = ''
  for (let i = 0; i < 8; i++) {
    if (i === 4) code += '-'
    code += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)]
  }
  return code
}

/** 比较时忽略大小写、空格与连字符，方便用户手抄。 */
export function normalizePairCode(input) {
  return String(input ?? '')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '')
}

export function addToken(state, { label, browser, ua }) {
  const token = newToken()
  const record = {
    id: `t_${randomBytes(6).toString('hex')}`,
    label: String(label ?? '').trim().slice(0, 60) || guessLabel(browser),
    browser: String(browser ?? 'unknown').slice(0, 20),
    hash: hashToken(token),
    createdAt: Date.now(),
    lastSeenAt: 0,
    revokedAt: 0,
  }
  state.tokens.push(record)
  // 一个安装一条令牌，但别让状态文件无限长大。
  if (state.tokens.length > 32) {
    state.tokens = state.tokens
      .slice()
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, 32)
  }
  return { token, record }
}

function guessLabel(browser) {
  if (browser === 'firefox') return 'Firefox 安装'
  if (browser === 'chromium') return 'Chromium 安装'
  return '浏览器安装'
}

export function revokeToken(state, id) {
  const record = state.tokens.find((entry) => entry.id === id)
  if (record === undefined) return false
  if (record.revokedAt === 0) record.revokedAt = Date.now()
  return true
}

export function findTokenByHash(state, token) {
  const hash = hashToken(token)
  return state.tokens.find((entry) => entry.hash === hash && entry.revokedAt === 0)
}
