// Auth store, state file and cross-process lock for dsh-plugin-workbuddy.
//
//   $DSH_HOME/workbuddy/auth.json   sign-ins, one account per site (0600)
//   $DSH_HOME/workbuddy/state.json  salts and remembered refusals (0600)
//   $DSH_HOME/workbuddy/*.lock      short-lived advisory locks
//
// DSH_HOME defaults to ~/.dsh; DSH_WORKBUDDY_AUTH overrides the auth file
// path (the CLI and the plugin both honour it).

import { closeSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync, chmodSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { randomBytes } from 'node:crypto'

/** Expand a leading `~` / `~/` against the OS home directory. */
export function expandHome(path) {
  if (path === '~') return homedir()
  if (path.startsWith('~/') || path.startsWith('~\\')) return join(homedir(), path.slice(2))
  return path
}

/** Resolve `$DSH_HOME` (default `~/.dsh`). */
export function dshHome(env = process.env) {
  const configured = typeof env?.DSH_HOME === 'string' ? env.DSH_HOME.trim() : ''
  return configured ? resolve(expandHome(configured)) : join(homedir(), '.dsh')
}

/** Default auth and state file paths, honouring `DSH_WORKBUDDY_AUTH`. */
export function defaultPaths(env = process.env) {
  const authOverride = typeof env?.DSH_WORKBUDDY_AUTH === 'string' ? env.DSH_WORKBUDDY_AUTH.trim() : ''
  const authFile = authOverride ? resolve(expandHome(authOverride)) : join(dshHome(env), 'workbuddy', 'auth.json')
  return { authFile, stateFile: stateFileFor(authFile) }
}

/** The state file that sits beside one auth file. */
export function stateFileFor(authFile) {
  return join(dirname(authFile), 'state.json')
}

function emptyStore() {
  return { version: 1, accounts: {} }
}

function ensureDir(file) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
}

/** Read a JSON file, `null` when missing or unreadable. */
function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}

function writeJsonAtomic(file, value) {
  ensureDir(file)
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 })
  try {
    chmodSync(tmp, 0o600)
  } catch {
    // best-effort on filesystems without POSIX modes
  }
  renameSync(tmp, file)
}

/** Read the auth store; a missing or corrupt file reads as empty. */
export function readStore(authFile) {
  const raw = readJson(authFile)
  if (!raw || typeof raw !== 'object' || typeof raw.accounts !== 'object' || raw.accounts === null) return emptyStore()
  return { version: 1, accounts: { ...raw.accounts } }
}

/** Write the auth store atomically with 0600 permissions. */
export function writeStore(authFile, store) {
  writeJsonAtomic(authFile, { version: 1, ...store })
}

/** Read the stored account for one site, or `null`. */
export function readAccount(authFile, siteId) {
  const account = readStore(authFile).accounts[siteId]
  return account && typeof account === 'object' ? account : null
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/**
 * Run `fn` holding an exclusive advisory lock file. The lock is a `wx`
 * created file carrying the owner's pid; one older than `staleMs` is con
 * sidered abandoned and removed.
 * @template T
 * @param {string} lockPath
 * @param {() => Promise<T>|T} fn
 * @param {{timeoutMs?: number, staleMs?: number}} [options]
 * @returns {Promise<T>}
 */
export async function withLock(lockPath, fn, options = {}) {
  const timeoutMs = options.timeoutMs ?? 15000
  const staleMs = options.staleMs ?? 45000
  ensureDir(lockPath)
  const deadline = Date.now() + timeoutMs
  let fd
  for (;;) {
    try {
      fd = openSync(lockPath, 'wx', 0o600)
      break
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error
      try {
        const st = statSync(lockPath)
        if (Date.now() - st.mtimeMs > staleMs) {
          rmSync(lockPath, { force: true })
          continue
        }
      } catch {
        continue
      }
      if (Date.now() >= deadline) throw new Error(`timed out waiting for lock ${lockPath}`)
      await sleep(25 + Math.floor(Math.random() * 40))
    }
  }
  try {
    writeFileSync(fd, `${process.pid}\n`)
  } catch {
    // the lock exists either way
  }
  try {
    return await fn()
  } finally {
    try {
      closeSync(fd)
    } catch {
      // already closed
    }
    try {
      rmSync(lockPath, { force: true })
    } catch {
      // already removed
    }
  }
}

/** Read-modify-write the auth store under its lock. */
export async function updateStore(authFile, mutate) {
  return withLock(`${authFile}.lock`, () => {
    const store = readStore(authFile)
    const result = mutate(store)
    writeStore(authFile, store)
    return result
  })
}

/** Replace one site's account (or remove it when `account` is null). */
export async function setAccount(authFile, siteId, account) {
  return updateStore(authFile, (store) => {
    if (account === null || account === undefined) delete store.accounts[siteId]
    else store.accounts[siteId] = account
    return account ?? null
  })
}

/** Remove one site's account. */
export async function clearAccount(authFile, siteId) {
  return setAccount(authFile, siteId, null)
}

// ---- state file (salt for conversation ids, remembered refusals) ----------

function emptyState() {
  return { version: 1, salt: '', refusedSystems: [] }
}

/** Read the plugin's state file (never throws). */
export function readState(stateFile) {
  const raw = readJson(stateFile)
  if (!raw || typeof raw !== 'object') return emptyState()
  return {
    version: 1,
    salt: typeof raw.salt === 'string' ? raw.salt : '',
    refusedSystems: Array.isArray(raw.refusedSystems) ? raw.refusedSystems.filter((x) => typeof x === 'string').slice(-64) : [],
  }
}

/** Write the plugin's state file. */
export function writeState(stateFile, state) {
  writeJsonAtomic(stateFile, { version: 1, ...state })
}

/** The persistent salt conversation ids are derived with; created on first use. */
export function ensureSalt(stateFile) {
  const state = readState(stateFile)
  if (state.salt) return { state, salt: state.salt }
  const salt = randomBytes(16).toString('hex')
  const next = { ...state, salt }
  try {
    writeJsonAtomic(stateFile, { version: 1, ...next })
  } catch {
    // read-only home: fall back to the in-memory salt for this run
  }
  return { state: next, salt }
}
