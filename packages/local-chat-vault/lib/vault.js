// Storage helpers for local-chat-vault: read the engine's on-disk session store,
// copy it to phone storage, and merge a copy back into the current device.
//
// Layout it relies on (DSH jsonl persistence):
//   <DSH_HOME>/sessions/<projectKey>/session-<uuid>/session.v4.jsonl.zstd
//   <DSH_HOME>/storages/session_projcache/sessions/session-<uuid>.json
//   <DSH_HOME>/attachments/…                 (images / files, optional)
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const NAME = 'local-chat-vault'

export function dshHome() {
  const fromEnv = process.env.DSH_HOME
  return typeof fromEnv === 'string' && fromEnv !== '' ? fromEnv : path.join(os.homedir(), '.dsh')
}

export const sessionsRoot = () => path.join(dshHome(), 'sessions')
export const projcacheRoot = () => path.join(dshHome(), 'storages', 'session_projcache', 'sessions')
export const attachmentsRoot = () => path.join(dshHome(), 'attachments')
export const filesIndex = () => path.join(dshHome(), 'llm-deepseek', 'files-v3.json')
export const stateFile = () => path.join(dshHome(), 'dsh-go', 'chat-vault.json')

/** Phone storage is the point: a backup survives an APK reinstall / new phone. */
export function backupRoot() {
  const override = process.env.CHAT_VAULT_DIR
  if (typeof override === 'string' && override !== '') return override
  const shared = '/sdcard/Download/DSH-Go/对话备份'
  try {
    fs.mkdirSync('/sdcard/Download', { recursive: true })
    // Touch the leaf once so a read-only mount falls back right away.
    fs.mkdirSync(shared, { recursive: true })
    return shared
  } catch {
    return path.join(dshHome(), 'dsh-go', 'chat-vault-backups')
  }
}

/** Same escaping as DSH's jsonl persistence (projectKey in dsh-session-persistence-jsonl). */
export function projectKey(cwd) {
  let readable = ''
  let separatorRun = false
  for (let index = 0; index < cwd.length; index += 1) {
    const code = cwd.charCodeAt(index)
    const ch = String.fromCharCode(code)
    if (ch === '/' || ch === '\\' || ch === ':') {
      if (!separatorRun) readable += '-'
      separatorRun = true
    } else if (ch !== '~' && /^[A-Za-z0-9._-]$/.test(ch)) {
      readable += ch
      separatorRun = false
    } else {
      readable += `~${code.toString(16).toUpperCase().padStart(4, '0')}`
      separatorRun = false
    }
  }
  return `--${(readable.replace(/^-+/, '') || 'root').slice(0, 251)}--`
}

const isDir = (target) => {
  try {
    return fs.statSync(target).isDirectory()
  } catch {
    return false
  }
}

export function dirBytes(dir) {
  let total = 0
  let entries
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true })
  } catch {
    return 0
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) total += dirBytes(full)
    else if (entry.isFile()) {
      try {
        total += fs.statSync(full).size
      } catch {}
    }
  }
  return total
}

const skip = (source) => path.basename(source) === 'session.lock'

/** Copy a tree; `session.lock` files are per-process guards and never travel. */
export function copyTree(source, dest) {
  fs.mkdirSync(dest, { recursive: true })
  fs.cpSync(source, dest, {
    recursive: true,
    force: true,
    errorOnExist: false,
    filter: (from) => !skip(from),
  })
}

export function humanBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 MB'
  const mb = bytes / 1024 / 1024
  if (mb < 1) return `${Math.max(1, Math.round(bytes / 1024))} KB`
  if (mb < 1024) return `${mb < 10 ? mb.toFixed(1) : Math.round(mb)} MB`
  return `${(mb / 1024).toFixed(1)} GB`
}

/** All session folders on this device: [{ project, id, dir, bytes, mtime }] */
export function scanSessions() {
  const root = sessionsRoot()
  const out = []
  let projects
  try {
    projects = fs.readdirSync(root, { withFileTypes: true })
  } catch {
    return out
  }
  for (const project of projects) {
    if (!project.isDirectory()) continue
    const projectDir = path.join(root, project.name)
    let sessions
    try {
      sessions = fs.readdirSync(projectDir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const session of sessions) {
      if (!session.isDirectory() || !session.name.startsWith('session-')) continue
      const dir = path.join(projectDir, session.name)
      let names = []
      try {
        names = fs.readdirSync(dir)
      } catch {}
      const hasBody = names.some((name) => name.startsWith('session.') && name.endsWith('.jsonl.zstd'))
      if (!hasBody) continue
      let mtime = 0
      try {
        mtime = fs.statSync(dir).mtimeMs
      } catch {}
      out.push({ project: project.name, id: session.name, dir, mtime })
    }
  }
  return out
}

export function readState() {
  try {
    const raw = JSON.parse(fs.readFileSync(stateFile(), 'utf8'))
    return raw !== null && typeof raw === 'object' ? raw : {}
  } catch {
    return {}
  }
}

export function writeState(patch) {
  const next = { ...readState(), ...patch }
  try {
    fs.mkdirSync(path.dirname(stateFile()), { recursive: true })
    fs.writeFileSync(stateFile(), `${JSON.stringify(next, null, 2)}\n`, 'utf8')
  } catch {}
  return next
}

const pad = (value) => String(value).padStart(2, '0')

function stamp(date) {
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}` +
    `_${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
  )
}

export function readMeta(dir) {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(dir, 'meta.json'), 'utf8'))
    return raw !== null && typeof raw === 'object' ? raw : undefined
  } catch {
    return undefined
  }
}

/** Newest first. */
export function listBackups() {
  const root = backupRoot()
  let entries
  try {
    entries = fs.readdirSync(root, { withFileTypes: true })
  } catch {
    return []
  }
  const out = []
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const dir = path.join(root, entry.name)
    const meta = readMeta(dir)
    if (meta === undefined && !isDir(path.join(dir, 'sessions'))) continue
    out.push({
      name: entry.name,
      dir,
      at: typeof meta?.at === 'number' ? meta.at : 0,
      sessions: typeof meta?.sessions === 'number' ? meta.sessions : undefined,
      attachments: meta?.attachments === true,
      bytes: dirBytes(dir),
    })
  }
  out.sort((a, b) => (b.at - a.at) || b.name.localeCompare(a.name))
  return out
}

/**
 * Copy the whole session store into a new timestamped folder under `backupRoot()`.
 * `sessionId` limits it to one conversation; `attachments` adds images / files.
 */
export function createBackup({ attachments = false, sessionId, device = '' } = {}) {
  const at = Date.now()
  const root = backupRoot()
  fs.mkdirSync(root, { recursive: true })
  const label = stamp(new Date(at)) + (typeof sessionId === 'string' ? '-one' : '')
  let dir = path.join(root, label)
  let suffix = 1
  while (fs.existsSync(dir)) {
    suffix += 1
    dir = path.join(root, `${label}-${suffix}`)
  }

  const all = scanSessions()
  const picked = typeof sessionId === 'string' ? all.filter((item) => item.id === sessionId) : all
  if (picked.length === 0) throw new Error('这台设备上还没有可备份的对话')

  const destSessions = path.join(dir, 'sessions')
  for (const item of picked) {
    copyTree(item.dir, path.join(destSessions, item.project, item.id))
    const cached = path.join(projcacheRoot(), `${item.id}.json`)
    if (fs.existsSync(cached)) {
      fs.mkdirSync(path.join(dir, 'projcache'), { recursive: true })
      fs.copyFileSync(cached, path.join(dir, 'projcache', `${item.id}.json`))
    }
  }

  if (attachments) {
    if (isDir(attachmentsRoot())) copyTree(attachmentsRoot(), path.join(dir, 'attachments'))
    if (fs.existsSync(filesIndex())) {
      fs.mkdirSync(path.join(dir, 'files'), { recursive: true })
      fs.copyFileSync(filesIndex(), path.join(dir, 'files', 'files-v3.json'))
    }
  }

  const meta = {
    at,
    sessions: picked.length,
    attachments,
    single: typeof sessionId === 'string' ? sessionId : undefined,
    device,
    project: picked[0]?.project,
  }
  fs.writeFileSync(path.join(dir, 'meta.json'), `${JSON.stringify(meta, null, 2)}\n`, 'utf8')
  writeState({ lastBackupAt: at, lastBackup: dir, lastBackupSessions: picked.length })
  return { dir, ...meta, bytes: dirBytes(dir) }
}

const mergeFileIndex = (from) => {
  try {
    const source = JSON.parse(fs.readFileSync(from, 'utf8'))
    if (!Array.isArray(source?.records)) return
    const target = filesIndex()
    let current = { formatVersion: source.formatVersion ?? 3, records: [] }
    try {
      const parsed = JSON.parse(fs.readFileSync(target, 'utf8'))
      if (Array.isArray(parsed?.records)) current = parsed
    } catch {}
    const seen = new Set(current.records.map((record) => record?.attachmentId).filter(Boolean))
    let added = 0
    for (const record of source.records) {
      const key = record?.attachmentId
      if (typeof key !== 'string' || seen.has(key)) continue
      seen.add(key)
      current.records.push(record)
      added += 1
    }
    if (added === 0) return
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.writeFileSync(target, `${JSON.stringify(current)}\n`, 'utf8')
  } catch {}
}

/**
 * Where restored conversations should land: the project folder this device already
 * uses for its chats. A brand-new device has none yet, so fall back to the cwd key.
 */
export function currentProject() {
  const counts = new Map()
  for (const item of scanSessions()) counts.set(item.project, (counts.get(item.project) ?? 0) + 1)
  let best
  let bestCount = 0
  for (const [project, count] of counts) {
    if (count > bestCount) {
      best = project
      bestCount = count
    }
  }
  if (best !== undefined) return best
  return projectKey(process.cwd() || '/root/workspace')
}

/**
 * Merge one backup folder back into this device. Existing conversations are never
 * overwritten: a session folder that already holds its jsonl body is left alone.
 */
export function restoreBackup(name) {
  const backups = listBackups()
  const picked = backups.find((item) => item.name === name) ?? backups[0]
  if (picked === undefined) throw new Error('还没有任何备份')

  const project = currentProject()
  const targetProjectDir = path.join(sessionsRoot(), project)
  fs.mkdirSync(targetProjectDir, { recursive: true })

  let restored = 0
  let kept = 0
  let corrupted = 0
  const sourceSessions = path.join(picked.dir, 'sessions')
  let projects = []
  try {
    projects = fs.readdirSync(sourceSessions, { withFileTypes: true }).filter((entry) => entry.isDirectory())
  } catch {}

  // A conversation already on this phone stays untouched, wherever it lives.
  // Empty `session-*` folders count too: they are tombstones of chats the user
  // deleted, and a restore must not bring those back.
  const present = new Set()
  try {
    for (const projectEntry of fs.readdirSync(sessionsRoot(), { withFileTypes: true })) {
      if (!projectEntry.isDirectory()) continue
      for (const entry of fs.readdirSync(path.join(sessionsRoot(), projectEntry.name), { withFileTypes: true })) {
        if (entry.isDirectory() && entry.name.startsWith('session-')) present.add(entry.name)
      }
    }
  } catch {}

  for (const projectEntry of projects) {
    const projectPath = path.join(sourceSessions, projectEntry.name)
    let sessions = []
    try {
      sessions = fs.readdirSync(projectPath, { withFileTypes: true })
    } catch {}
    for (const session of sessions) {
      if (!session.isDirectory() || !session.name.startsWith('session-')) continue
      const from = path.join(projectPath, session.name)
      const to = path.join(targetProjectDir, session.name)
      let names = []
      try {
        names = fs.readdirSync(from)
      } catch {}
      if (!names.some((file) => file.startsWith('session.') && file.endsWith('.jsonl.zstd'))) {
        corrupted += 1
        continue
      }
      if (present.has(session.name)) {
        kept += 1
        continue
      }
      copyTree(from, to)
      present.add(session.name)
      restored += 1
    }
  }

  // List metadata (title / timestamps) so restored rows are not untitled.
  const sourceCache = path.join(picked.dir, 'projcache')
  try {
    for (const entry of fs.readdirSync(sourceCache, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue
      const to = path.join(projcacheRoot(), entry.name)
      if (fs.existsSync(to)) continue
      fs.mkdirSync(projcacheRoot(), { recursive: true })
      fs.copyFileSync(path.join(sourceCache, entry.name), to)
    }
  } catch {}

  if (picked.attachments) {
    const from = path.join(picked.dir, 'attachments')
    if (isDir(from)) {
      try {
        fs.cpSync(from, attachmentsRoot(), { recursive: true, force: false, errorOnExist: false })
      } catch {}
    }
    mergeFileIndex(path.join(picked.dir, 'files', 'files-v3.json'))
  }

  const at = Date.now()
  writeState({ lastRestoreAt: at, lastRestoreSessions: restored, lastRestoreFrom: picked.name })
  return { restored, kept, corrupted, project, backup: picked.name }
}

export function overview() {
  const sessions = scanSessions()
  const backups = listBackups()
  const state = readState()
  return {
    sessions: sessions.length,
    bytes: sessions.reduce((sum, item) => sum + dirBytes(item.dir), 0),
    backups,
    lastBackupAt: typeof state.lastBackupAt === 'number' ? state.lastBackupAt : undefined,
    lastRestoreAt: typeof state.lastRestoreAt === 'number' ? state.lastRestoreAt : undefined,
    lastRestoreSessions: typeof state.lastRestoreSessions === 'number' ? state.lastRestoreSessions : undefined,
  }
}

export function relativeTime(at, now = Date.now()) {
  if (typeof at !== 'number' || at <= 0) return undefined
  const diff = Math.max(0, now - at)
  const minutes = Math.floor(diff / 60000)
  if (minutes < 1) return '刚刚'
  if (minutes < 60) return `${minutes} 分钟前`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours} 小时前`
  const days = Math.floor(hours / 24)
  if (days < 30) return `${days} 天前`
  return new Date(at).toLocaleDateString()
}
