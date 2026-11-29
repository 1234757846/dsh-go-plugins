// 站点、账号密码和 cookie 的本地存储。
// 密码单独放在 credentials.json（权限 600），不进视图、不进对话、不进日志。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const HOME = process.env.DSH_HOME?.trim() || path.join(os.homedir(), '.dsh')
export const DIR = path.join(HOME, 'dsh-go', 'auto-login')
const SITES = path.join(DIR, 'sites.json')
const SECRETS = path.join(DIR, 'credentials.json')
const COOKIES = path.join(DIR, 'cookies')

function ensure() {
  fs.mkdirSync(DIR, { recursive: true, mode: 0o700 })
}

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return fallback
  }
}

function writeJson(file, value, mode) {
  ensure()
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, { encoding: 'utf8', mode })
  try {
    fs.chmodSync(file, mode)
  } catch {}
}

/** 没写协议时补 https://，只接受 http/https。 */
export function normalizeUrl(input) {
  let text = String(input ?? '').trim()
  if (text === '') return ''
  // 写了别的协议（ftp:// 之类）就拒绝，不要拼成奇怪的地址。
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(text) && !/^https?:\/\//i.test(text)) return ''
  if (!/^https?:\/\//i.test(text)) text = `https://${text}`
  try {
    const parsed = new URL(text)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return ''
    return parsed.toString()
  } catch {
    return ''
  }
}

export function hostOf(url) {
  try {
    return new URL(url).host
  } catch {
    return ''
  }
}

export function loadSites() {
  const list = readJson(SITES, [])
  return Array.isArray(list) ? list : []
}

export function saveSites(list) {
  writeJson(SITES, list, 0o600)
}

/** 新增或更新一个站点。 */
export function upsertSite({ host, url, username }) {
  const list = loadSites()
  const id = `${host}|${String(username ?? '').trim().toLowerCase()}`
  const existing = list.find((site) => site.id === id)
  if (existing === undefined) list.unshift({ id, host, url, username })
  else {
    existing.url = url
    existing.username = username
  }
  saveSites(list)
  return id
}

export function secretKey(host, username) {
  return `${host}|${String(username ?? '').trim().toLowerCase()}`
}

export function loadSecrets() {
  const value = readJson(SECRETS, {})
  return value && typeof value === 'object' ? value : {}
}

export function getSecret(host, username) {
  return loadSecrets()[secretKey(host, username)] ?? ''
}

export function setSecret(host, username, password) {
  const all = loadSecrets()
  all[secretKey(host, username)] = password
  writeJson(SECRETS, all, 0o600)
}

export function saveCookies(host, jar) {
  ensure()
  fs.mkdirSync(COOKIES, { recursive: true, mode: 0o700 })
  const file = path.join(COOKIES, `${host.replace(/[^a-zA-Z0-9._-]/g, '_')}.json`)
  writeJson(file, Object.fromEntries(jar), 0o600)
}

export function loadCookies(host) {
  ensure()
  const file = path.join(COOKIES, `${host.replace(/[^a-zA-Z0-9._-]/g, '_')}.json`)
  const value = readJson(file, {})
  return new Map(Object.entries(value && typeof value === 'object' ? value : {}))
}
