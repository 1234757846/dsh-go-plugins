// WebDAV sync for local-chat-vault.
//
// One account (any WebDAV disk: 坚果云, Nextcloud, 群晖, …), one remote folder.
// Every conversation is uploaded as its own file pair, so a big account syncs
// incrementally instead of re-sending everything.
//
// Remote layout (default <base>/dsh-chat-vault/):
//   index.json                     { updatedAt, sessions: { <id>: { size, updatedAt } } }
//   sessions/<id>/session.v4.jsonl.zstd
//   sessions/<id>/meta.json        { title, project, updatedAt }
import fs from 'node:fs'
import path from 'node:path'
import { currentProject, dshHome, projcacheRoot, scanSessions, sessionsRoot } from './vault.js'

export const CONFIG_FILE = () => path.join(dshHome(), 'dsh-go', 'chat-vault-sync.json')

export function readConfig() {
  try {
    const raw = JSON.parse(fs.readFileSync(CONFIG_FILE(), 'utf8'))
    if (raw === null || typeof raw !== 'object') return undefined
    if (typeof raw.url !== 'string' || raw.url === '') return undefined
    return {
      url: raw.url.replace(/\/+$/, ''),
      user: typeof raw.user === 'string' ? raw.user : '',
      password: typeof raw.password === 'string' ? raw.password : '',
      dir: typeof raw.dir === 'string' && raw.dir !== '' ? raw.dir.replace(/^\/+|\/+$/g, '') : 'dsh-chat-vault',
      auto: raw.auto !== false,
    }
  } catch {
    return undefined
  }
}

export function writeConfig(config) {
  const file = CONFIG_FILE()
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, `${JSON.stringify(config, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
  try {
    fs.chmodSync(file, 0o600)
  } catch {}
  return file
}

const authHeader = (config) =>
  'Basic ' + Buffer.from(`${config.user}:${config.password}`, 'utf8').toString('base64')

const encodePath = (value) => value.split('/').map(encodeURIComponent).join('/')

const remoteUrl = (config, sub) => {
  const base = config.url.replace(/\/+$/, '')
  const dir = config.dir.replace(/^\/+|\/+$/g, '')
  const tail = sub === undefined ? '' : `/${sub.replace(/^\/+/, '')}`
  return `${base}/${encodePath(dir)}${tail}`
}

/** Absolute collection path under the disk root (used while creating folders). */
const rootUrl = (config, sub) =>
  `${config.url.replace(/\/+$/, '')}/${encodePath(sub.replace(/^\/+/, ''))}`

async function request(config, method, sub, { body, headers = {}, timeoutMs = 20000, absolute = false } = {}) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  const target = absolute ? rootUrl(config, sub) : remoteUrl(config, sub)
  try {
    const response = await fetch(target, {
      method,
      body,
      headers: { authorization: authHeader(config), ...headers },
      signal: controller.signal,
      redirect: 'follow',
    })
    if (process.env.CHAT_VAULT_DEBUG) {
      console.error(`[vault] ${method} ${target} → ${response.status}`)
    }
    return response
  } finally {
    clearTimeout(timer)
  }
}

export async function ensureDirs(config, extra = '') {
  const dir = config.dir.replace(/^\/+|\/+$/g, '')
  const parts = (extra === '' ? dir : `${dir}/${extra.replace(/^\/+/, '')}`).split('/')
  let sub = ''
  for (const part of parts) {
    sub = sub === '' ? part : `${sub}/${part}`
    const response = await request(config, 'MKCOL', sub, { absolute: true })
    // 201 created; 405 already there; 409 parent still missing (retry next loop).
    if ([201, 200, 405, 409].includes(response.status)) continue
    if (response.status === 401 || response.status === 403) throw new Error('账号或密码不对')
    if (response.status === 404) continue
    throw new Error(`网盘返回 ${response.status}（创建文件夹 ${sub}）`)
  }
}

/** Names directly under `sub` (e.g. session folders), from PROPFIND depth 1. */
async function listDir(config, sub) {
  const response = await request(config, 'PROPFIND', sub, {
    headers: { depth: '1', 'content-type': 'application/xml' },
    body:
      '<?xml version="1.0" encoding="utf-8"?>' +
      '<d:propfind xmlns:d="DAV:"><d:prop><d:getcontentlength/><d:getlastmodified/></d:prop></d:propfind>',
  })
  if (response.status === 404) return []
  if (response.status === 401 || response.status === 403) throw new Error('账号或密码不对')
  if (response.status >= 400) throw new Error(`网盘返回 ${response.status}`)
  const xml = await response.text()
  const self = new RegExp(`/${escapeRegExp(config.dir.replace(/^\/+|\/+$/g, ''))}/?$`)
  const out = []
  for (const match of xml.matchAll(/<[a-z0-9]*:href>([^<]+)<\/[a-z0-9]*:href>/gi)) {
    const href = decodeURIComponent(match[1]).replace(/\/+$/, '')
    const name = href.slice(href.lastIndexOf('/') + 1)
    if (name === '' || self.test(href)) continue
    out.push(name)
  }
  return out
}

const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

export async function putFile(config, sub, bytes) {
  const response = await request(config, 'PUT', sub, {
    body: bytes,
    headers: { 'content-type': 'application/octet-stream' },
    timeoutMs: 60000,
  })
  if (response.status === 401 || response.status === 403) throw new Error('账号或密码不对')
  if (response.status >= 400) throw new Error(`上传失败（${response.status}）`)
}

export async function getFile(config, sub) {
  const response = await request(config, 'GET', sub, { timeoutMs: 60000 })
  if (!response.ok) throw new Error(`下载失败（${response.status}）`)
  return Buffer.from(await response.arrayBuffer())
}

export async function testConnection(config) {
  await ensureDirs(config)
  const response = await request(config, 'PROPFIND', undefined, { headers: { depth: '0' } })
  if (response.status === 401 || response.status === 403) throw new Error('账号或密码不对')
  if (response.status >= 400 && response.status !== 404) throw new Error(`网盘返回 ${response.status}`)
  return true
}

const bodyFile = (dir) => {
  let names = []
  try {
    names = fs.readdirSync(dir)
  } catch {
    return undefined
  }
  return names.find((name) => name.startsWith('session.') && name.endsWith('.jsonl.zstd'))
}

async function readIndex(config) {
  try {
    const raw = JSON.parse((await getFile(config, 'index.json')).toString('utf8'))
    if (raw !== null && typeof raw === 'object' && raw.sessions !== null && typeof raw.sessions === 'object') {
      return { updatedAt: raw.updatedAt ?? 0, sessions: raw.sessions }
    }
  } catch {}
  return { updatedAt: 0, sessions: {} }
}

const writeIndex = async (config, index) => {
  await putFile(config, 'index.json', Buffer.from(JSON.stringify(index, null, 2), 'utf8'))
}

/** Upload conversations this phone has and the disk does not (or a newer version). */
export async function syncUp(config) {
  await ensureDirs(config)
  const index = await readIndex(config)
  let uploaded = 0
  let skipped = 0
  for (const item of scanSessions()) {
    const name = bodyFile(item.dir)
    if (name === undefined) continue
    const file = path.join(item.dir, name)
    let size = 0
    try {
      size = fs.statSync(file).size
    } catch {
      continue
    }
    const known = index.sessions[item.id]
    if (known !== undefined && known.size === size && known.project === item.project) {
      skipped += 1
      continue
    }
    const bytes = fs.readFileSync(file)
    await ensureDirs(config, `sessions/${item.id}`)
    await putFile(config, `sessions/${item.id}/${name}`, bytes)
    // The list metadata (title, timestamps) travels verbatim next to the body.
    const cached = path.join(projcacheRoot(), `${item.id}.json`)
    if (fs.existsSync(cached)) {
      await putFile(config, `sessions/${item.id}/projcache.json`, fs.readFileSync(cached))
    }
    let title
    try {
      title = JSON.parse(fs.readFileSync(cached, 'utf8'))?.record?.rows?.title?.val
      if (typeof title !== 'string') title = undefined
    } catch {}
    await putFile(
      config,
      `sessions/${item.id}/meta.json`,
      Buffer.from(JSON.stringify({ title, project: item.project, updatedAt: Date.now(), size }), 'utf8'),
    )
    index.sessions[item.id] = { size, project: item.project, updatedAt: Date.now(), title }
    uploaded += 1
  }
  index.updatedAt = Date.now()
  await writeIndex(config, index)
  return { uploaded, skipped, remote: Object.keys(index.sessions).length }
}

/** Pull conversations the disk has and this phone is missing. */
export async function syncDown(config) {
  await ensureDirs(config)
  const index = await readIndex(config)
  const project = currentProject()
  const targetDir = path.join(sessionsRoot(), project)
  const present = new Set()
  try {
    for (const projectEntry of fs.readdirSync(sessionsRoot(), { withFileTypes: true })) {
      if (!projectEntry.isDirectory()) continue
      for (const entry of fs.readdirSync(path.join(sessionsRoot(), projectEntry.name), { withFileTypes: true })) {
        if (entry.isDirectory() && entry.name.startsWith('session-')) present.add(entry.name)
      }
    }
  } catch {}

  // index.json is last-writer-wins across devices, so also trust the folders on
  // disk: a conversation uploaded elsewhere but missing from the index still comes.
  try {
    for (const name of await listDir(config, 'sessions')) {
      if (name.startsWith('session-') && index.sessions[name] === undefined) index.sessions[name] = {}
    }
  } catch {}

  let downloaded = 0
  let skipped = 0
  for (const [id] of Object.entries(index.sessions)) {
    if (present.has(id)) {
      skipped += 1
      continue
    }
    const name = `session.v4.jsonl.zstd`
    let bytes
    try {
      bytes = await getFile(config, `sessions/${id}/${name}`)
    } catch {
      try {
        // Unknown naming: ask the folder what the body file is called.
        const names = await listDir(config, `sessions/${id}`)
        const candidate = names.find((entry) => entry.startsWith('session.') && entry.endsWith('.jsonl.zstd'))
        if (candidate === undefined) continue
        bytes = await getFile(config, `sessions/${id}/${candidate}`)
      } catch {
        continue
      }
    }
    const dir = path.join(targetDir, id)
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, name), bytes)
    // Copy the uploader's projection cache verbatim; never synthesize one.
    try {
      const localCache = path.join(projcacheRoot(), `${id}.json`)
      if (!fs.existsSync(localCache)) {
        const cacheBytes = await getFile(config, `sessions/${id}/projcache.json`)
        fs.mkdirSync(projcacheRoot(), { recursive: true })
        fs.writeFileSync(localCache, cacheBytes)
      }
    } catch {}
    downloaded += 1
  }
  return { downloaded, skipped, remote: Object.keys(index.sessions).length, project }
}

/** Both directions in one go: pull what is missing, then push what is new. */
export async function syncBoth(config) {
  const down = await syncDown(config)
  const up = await syncUp(config)
  return { down, up }
}

export function remoteKeyHint(config) {
  return `${config.url}/${config.dir}`
}
