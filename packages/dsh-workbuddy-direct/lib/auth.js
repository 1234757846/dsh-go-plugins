// Sign-in and token lifecycle for WorkBuddy accounts (both builds).
//
// Browser sign-in mirrors WorkBuddy's own desktop app:
//   1. POST /v2/plugin/auth/state   -> { state, authUrl }
//   2. open authUrl (Tencent's sign-in page) in the browser
//   3. poll GET /v2/plugin/auth/token?state=...   (code 11217 = not finished yet)
//   4. GET /v2/plugin/login/account?state=...     (uid, nickname, enterprise)
//
// Tokens are rotated by POST /v2/plugin/auth/token/refresh with the refresh
// token in `X-Refresh-Token`. A refresh token is single-use: spending it twice
// makes WorkBuddy revoke the sign-in (code 12153), so refreshes are serialised
// through a lock file and single-flight map, and the store is re-read under
// the lock before spending anything.

import { randomBytes } from 'node:crypto'
import { fetchTimed, wbCall } from './client.js'
import { NO_AUTH_HEADERS, clientVersions, domainOf } from './sites.js'
import { WorkBuddyError, isSignInGone, isRefreshRefused } from './errors.js'
import { defaultPaths, readAccount, readStore, writeStore, withLock } from './store.js'

/** How a browser sign-in waits for WorkBuddy to confirm it. */
export const SIGN_IN = { pollMs: 1000, totalMs: 5 * 60 * 1000, askMs: 15000, unanswered: 3 }

const EARLY_MS = 60 * 1000 // refresh when this close to expiry
const AHEAD_MS = 10 * 86400 * 1000 // long-lived browser tokens are renewed this far ahead
const LONG_MS = 2 * AHEAD_MS // a token minted to live this long uses the ahead policy
const AGED_MS = 86400 * 1000 // ...or once it is this old (WorkBuddy's app renews at every start)

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** Decode a JWT's payload claims without verifying it; `null` when not a JWT. */
export function jwtClaims(token) {
  const seg = String(token ?? '').split('.')[1]
  if (!seg) return null
  try {
    const claims = JSON.parse(Buffer.from(seg, 'base64url').toString('utf8'))
    return claims && typeof claims === 'object' ? claims : null
  } catch {
    return null
  }
}

/** Lifetime the access token was minted for (ms), 0 when not a JWT with iat/exp. */
export function tokenLifeMs(accessToken) {
  const c = jwtClaims(accessToken)
  const iat = Number(c?.iat)
  const exp = Number(c?.exp)
  return iat > 0 && exp > iat ? (exp - iat) * 1000 : 0
}

/** Age of the access token (ms) from its `iat` claim, 0 when unknown. */
export function tokenAgeMs(accessToken) {
  const iat = Number(jwtClaims(accessToken)?.iat)
  return iat > 0 ? Math.max(0, Date.now() - iat * 1000) : 0
}

/** Build the account an API key is sent as (WorkBuddy's own CLI convention). */
export function apiKeyAccount(site, key) {
  const trimmed = String(key ?? '').trim()
  if (!trimmed) throw new Error('API Key 不能为空')
  return {
    site: site.id,
    source: 'key',
    apiKey: trimmed,
    accessToken: trimmed,
    refreshToken: '',
    uid: `anonymous_${trimmed.slice(-8)}`,
    domain: '',
    enterpriseId: '',
    enterpriseName: '',
    accountName: `${site.displayName} API Key (…${trimmed.slice(-4)})`,
    obtainedAt: Date.now(),
  }
}

/** Whether this account's key may read /v3/config (only ck_/pt_ keys do). */
export function keyReadsConfig(account) {
  return account?.source !== 'key' || /^(ck_|pt_)/.test(String(account.apiKey ?? ''))
}

/** Merge a token answer (sign-in or refresh) into an account. */
export function mergeToken(base, got) {
  const now = Date.now()
  const num = (v) => {
    const n = Number(v)
    return Number.isFinite(n) ? n : 0
  }
  const out = { ...base }
  if (typeof got?.accessToken === 'string' && got.accessToken) out.accessToken = got.accessToken
  if (typeof got?.refreshToken === 'string' && got.refreshToken) out.refreshToken = got.refreshToken
  if (typeof got?.domain === 'string' && got.domain) out.domain = got.domain
  if (typeof got?.tokenType === 'string' && got.tokenType) out.tokenType = got.tokenType
  if (num(got?.expiresAt) > 0) out.expiresAt = num(got.expiresAt)
  else if (num(got?.expiresIn) > 0) out.expiresAt = now + num(got.expiresIn) * 1000
  if (num(got?.refreshExpiresAt) > 0) out.refreshExpiresAt = num(got.refreshExpiresAt)
  else if (num(got?.refreshExpiresIn) > 0) out.refreshExpiresAt = now + num(got.refreshExpiresIn) * 1000
  else if (got?.refreshToken) {
    // a new refresh token without a stated end: use its own exp claim, never the old token's end
    const exp = Number(jwtClaims(got.refreshToken)?.exp)
    if (exp > 0) out.refreshExpiresAt = exp * 1000
    else delete out.refreshExpiresAt
  }
  return out
}

/** Human name for a signed-in account: nickname plus the enterprise's name. */
export function accountName(who, ent) {
  const person = who?.nickname || who?.phoneNumber || who?.uid || ''
  if (!ent?.id) return person
  const team = ent.name || `enterprise ${ent.id.slice(-6)}`
  return person ? `${person} · ${team}` : team
}

async function resolveEnterprise(site, account, who, { fetchImpl, env, signal }) {
  const entName = (x) => (typeof x?.enterpriseName === 'string' ? x.enterpriseName.trim() : '')
  const own = typeof who?.enterpriseId === 'string' ? who.enterpriseId.trim() : ''
  const type = String(who?.type ?? '').trim().toLowerCase()
  if (!own && (!type || type === 'personal')) return { id: '', name: '' }
  if (own && entName(who)) return { id: own, name: entName(who) }
  let list
  try {
    list = await wbCall(site, account, 'GET', '/v2/plugin/accounts', {
      headers: { Authorization: `Bearer ${account.accessToken}`, 'X-Domain': domainOf(site, account) },
      fetchImpl,
      env,
      signal,
      timeoutMs: 10000,
    })
  } catch {
    return { id: own, name: '' }
  }
  const mine = (Array.isArray(list?.accounts) ? list.accounts : [])
    .filter((x) => x?.uid === who.uid && typeof x.enterpriseId === 'string' && x.enterpriseId.trim())
  if (own) return { id: own, name: entName(mine.find((x) => x.enterpriseId.trim() === own)) }
  const same = mine.filter((x) => String(x.type ?? '').trim().toLowerCase() === type)
  const last = mine.filter((x) => x.lastLogin)
  const pick = same.length === 1 ? same[0] : last.length === 1 ? last[0] : mine.length === 1 ? mine[0] : undefined
  return pick ? { id: pick.enterpriseId.trim(), name: entName(pick) } : { id: '', name: '' }
}

/**
 * Poll a WorkBuddy endpoint until it returns data.
 * Errors whose code is in `retry`, or HTTP 408/429, mean "not yet".
 * @returns {Promise<object>}
 */
async function poll(site, path, headers, options) {
  const { retry = [], deadline, pollMs, signal, fetchImpl, env, totalMs } = options
  let missed = 0
  for (;;) {
    if (signal?.aborted) throw signal.reason ?? new DOMException('登录已取消', 'AbortError')
    const left = deadline - Date.now()
    if (left <= 0) {
      const mins = Math.max(1, Math.round(totalMs / 60000))
      throw new WorkBuddyError(`${site.displayName} 在 ${mins} 分钟内没有确认登录，请重新运行登录`, { signIn: 'required' })
    }
    try {
      const data = await wbCall(site, null, 'GET', path, {
        headers,
        timeoutMs: Math.min(SIGN_IN.askMs, left),
        signal,
        fetchImpl,
        env,
      })
      missed = 0
      if (data && typeof data === 'object' && Object.keys(data).length > 0) return data
    } catch (error) {
      if (signal?.aborted) throw error
      if (error instanceof WorkBuddyError && (retry.includes(error.code) || error.status === 408 || error.status === 429)) {
        missed = 0
      } else if (error?.name === 'WorkBuddyTransportError') {
        if (++missed >= SIGN_IN.unanswered) throw error
      } else {
        throw error
      }
    }
    await sleep(pollMs)
  }
}

/**
 * Interactive browser sign-in for one site.
 * @param {object} site
 * @param {object} options
 * @param {string} [options.authFile] - persist the account here when given
 * @param {(url: string, site: object) => (void|Promise<void>)} [options.onUrl] - called with the sign-in URL
 * @param {number} [options.timeoutMs]
 * @param {number} [options.pollMs]
 * @param {AbortSignal} [options.signal]
 * @param {Fetch} [options.fetchImpl]
 * @param {object} [options.env]
 * @returns {Promise<object>} the stored account
 */
export async function browserSignIn(site, options = {}) {
  const {
    authFile,
    fetchImpl = fetch,
    env = process.env,
    signal,
    timeoutMs = SIGN_IN.totalMs,
    pollMs = SIGN_IN.pollMs,
    onUrl,
  } = options
  const versions = clientVersions(site, env)
  const state = await wbCall(site, null, 'POST', `/v2/plugin/auth/state?platform=${encodeURIComponent(site.platform)}`, {
    headers: NO_AUTH_HEADERS,
    body: {},
    fetchImpl,
    env,
    signal,
  })
  if (!state?.state || !state?.authUrl) throw new WorkBuddyError(`${site.displayName} 没有返回登录地址`)
  let url
  try {
    url = new URL(state.authUrl)
  } catch {
    throw new WorkBuddyError(`${site.displayName} 返回的登录地址无效`)
  }
  if (url.protocol !== 'https:') throw new WorkBuddyError(`${site.displayName} 返回的登录地址不是 https`)
  url.searchParams.set('version', versions.app)
  url.searchParams.set('loginSessionId', randomBytes(16).toString('hex'))
  await onUrl?.(url.toString(), site)

  const q = encodeURIComponent(state.state)
  const deadline = Date.now() + timeoutMs
  const token = await poll(site, `/v2/plugin/auth/token?state=${q}`, {}, {
    retry: [11217], deadline, pollMs, signal, fetchImpl, env, totalMs: timeoutMs, site,
  })
  if (!token.accessToken) throw new WorkBuddyError(`${site.displayName} 没有返回 accessToken`)
  const base = { site: site.id, source: 'browser', tokenType: 'Bearer' }
  let account = mergeToken(base, token)

  const who = await poll(site, `/v2/plugin/login/account?state=${q}`, {
    Authorization: `Bearer ${account.accessToken}`,
    'X-Domain': domainOf(site, account),
    'X-No-User-Id': 'true',
    'X-No-Enterprise-Id': 'true',
  }, { retry: [12151], deadline, pollMs, signal, fetchImpl, env, totalMs: timeoutMs, site })
  account.uid = typeof who?.uid === 'string' ? who.uid : ''
  const ent = await resolveEnterprise(site, account, who, { fetchImpl, env, signal })
  account.enterpriseId = ent.id
  account.enterpriseName = ent.name
  account.accountName = accountName(who, ent)
  account.nickname = typeof who?.nickname === 'string' ? who.nickname : ''
  account.type = typeof who?.type === 'string' ? who.type : ''
  account.obtainedAt = Date.now()
  delete account.invalid

  if (authFile) await saveAccount(authFile, site.id, account)
  return account
}

/** Save (or replace) one site's account under the store lock. */
export async function saveAccount(authFile, siteId, account) {
  return withLock(`${authFile}.lock`, () => {
    const store = readStore(authFile)
    store.accounts[siteId] = account
    writeStore(authFile, store)
    return account
  })
}

/** Remove one site's account under the store lock. */
export async function removeAccount(authFile, siteId) {
  return withLock(`${authFile}.lock`, () => {
    const store = readStore(authFile)
    const had = Boolean(store.accounts[siteId])
    delete store.accounts[siteId]
    writeStore(authFile, store)
    return had
  })
}

function markInvalid(authFile, siteId, spentRefreshToken, error) {
  if (!authFile) return
  const store = readStore(authFile)
  const current = store.accounts[siteId]
  // only mark the generation whose refresh token WorkBuddy refused
  if (!current || current.refreshToken !== spentRefreshToken) return
  store.accounts[siteId] = {
    ...current,
    invalid: { at: Date.now(), reason: String(error?.msg || error?.message || error).slice(0, 300) },
  }
  writeStore(authFile, store)
}

const inflightRefresh = new Map()

/**
 * Rotate one account's tokens. Single-flight per refresh token across the
 * process, and serialised across processes through `${authFile}.lock`.
 * @param {object} site
 * @param {object} account
 * @param {{authFile?: string, fetchImpl?: Fetch, env?: object, signal?: AbortSignal}} [options]
 * @returns {Promise<object>} the refreshed (and saved) account
 */
export function refreshAccount(site, account, options = {}) {
  if (account?.source === 'key' || !account?.refreshToken) {
    return Promise.reject(new WorkBuddyError(`${site.displayName} 账号没有可用的 refresh token，请重新登录`, { signIn: 'expired' }))
  }
  const key = `${site.id}\n${account.refreshToken}`
  const running = inflightRefresh.get(key)
  if (running) return running
  const task = doRefresh(site, account, options).finally(() => inflightRefresh.delete(key))
  inflightRefresh.set(key, task)
  return task
}

async function doRefresh(site, account, options) {
  const { authFile, fetchImpl = fetch, env = process.env, signal } = options
  const spent = account.refreshToken

  const exchange = async () => {
    if (account.refreshExpiresAt && Date.now() >= account.refreshExpiresAt) {
      throw new WorkBuddyError(`${site.displayName} 的 refresh token 已过期，请重新运行 \`dsh-workbuddy login --site ${site.id}\``, { signIn: 'expired', code: 12153, status: 401 })
    }
    const ent = typeof account.enterpriseId === 'string' ? account.enterpriseId.trim() : ''
    let got
    try {
      got = await wbCall(site, account, 'POST', '/v2/plugin/auth/token/refresh', {
        headers: {
          'X-Refresh-Token': spent,
          'X-Auth-Refresh-Source': 'plugin',
          'X-Domain': domainOf(site, account),
          ...(ent ? { 'X-Enterprise-Id': ent, 'X-Tenant-Id': ent } : {}),
        },
        body: {},
        fetchImpl,
        env,
        signal,
        timeoutMs: 20000,
      })
    } catch (error) {
      if (isSignInGone(error) || (isRefreshRefused(error) && error.code === 12153)) {
        markInvalid(authFile, site.id, spent, error)
        throw new WorkBuddyError(
          `${site.displayName} 的登录已失效（${error.msg || error.message}）。请重新运行 \`dsh-workbuddy login --site ${site.id}\``,
          { code: error.code || 12153, status: error.status || 401, msg: error.msg || error.message, signIn: 'expired', cause: error },
        )
      }
      throw error
    }
    if (!got?.accessToken) throw new WorkBuddyError(`${site.displayName} 刷新登录没有返回 accessToken`, { signIn: 'expired' })
    const next = { ...mergeToken(account, got), refreshedAt: Date.now() }
    delete next.invalid
    return next
  }

  if (!authFile) return exchange()

  return withLock(`${authFile}.lock`, async () => {
    // Another process may have rotated these tokens since `account` was read.
    const stored = readAccount(authFile, site.id)
    if (stored && stored.source !== 'key' && stored.refreshToken && stored.refreshToken !== spent && stored.accessToken && !stored.invalid) {
      return stored
    }
    const next = await exchange()
    const store = readStore(authFile)
    const current = store.accounts[site.id]
    if (!current || current.refreshToken === spent || (current.refreshToken === '' && current.accessToken === account.accessToken)) {
      store.accounts[site.id] = next
      writeStore(authFile, store)
    }
    return next
  })
}

function stale(account) {
  return Boolean(account.expiresAt) && Date.now() >= account.expiresAt - EARLY_MS
}

function ahead(account) {
  if (account.source !== 'browser' || !account.refreshToken) return false
  const left = (account.expiresAt ?? 0) - Date.now()
  return left > 0 && tokenLifeMs(account.accessToken) >= LONG_MS && (left <= AHEAD_MS || tokenAgeMs(account.accessToken) >= AGED_MS)
}

/** Whether an account should be refreshed before its next request. */
export function needsRefresh(account) {
  if (!account || account.source === 'key') return false
  return stale(account) || ahead(account)
}

/** Whether the account's access token is already past (or within 5s of) its end. */
export function accessExpired(account) {
  return Boolean(account?.expiresAt) && Date.now() >= account.expiresAt - 5000
}

/**
 * Return the account to use for one request, refreshing its tokens first when
 * they are near their end. With `force`, a 401-triggered renewal is attempted
 * even when the stored expiry looks fine; a transient renewal failure still
 * falls back to the current access token when that token has not expired.
 * @param {object} site
 * @param {{authFile?: string, fetchImpl?: Fetch, env?: object, signal?: AbortSignal, force?: boolean}} [options]
 */
export async function ensureAccess(site, options = {}) {
  const { authFile, fetchImpl = fetch, env = process.env, signal, force = false } = options
  const file = authFile ?? defaultPaths(env).authFile
  const account = readAccount(file, site.id)
  if (!account) {
    throw new WorkBuddyError(
      `${site.displayName} 尚未登录：请在终端运行 \`dsh-workbuddy login --site ${site.id}\` 完成登录`,
      { signIn: 'required' },
    )
  }
  if (account.source === 'key' || !account.refreshToken) return account
  if (account.invalid) {
    throw new WorkBuddyError(
      `${site.displayName} 的登录已失效（${account.invalid.reason || 'refresh token revoked'}）：请重新运行 \`dsh-workbuddy login --site ${site.id}\``,
      { signIn: 'expired', code: 12153, status: 401 },
    )
  }
  if (force || needsRefresh(account)) {
    try {
      return await refreshAccount(site, account, { authFile: file, fetchImpl, env, signal })
    } catch (error) {
      if (error?.signIn === 'expired' || isSignInGone(error)) throw error
      if (!force && account.accessToken && !accessExpired(account)) return account
      throw error
    }
  }
  return account
}
