// Low-level HTTP plumbing for WorkBuddy's plugin/API endpoints.

import { endpointOf, domainOf, clientVersions, cliUserAgent } from './sites.js'
import { WorkBuddyError, WorkBuddyTransportError } from './errors.js'

/** Default per-request timeout for control-plane calls (auth, config). */
export const DEFAULT_TIMEOUT_MS = 30000

/**
 * `fetch` with a deadline and uniform transport errors.
 * A caller abort (options.signal) is rethrown as-is; a timeout becomes a
 * WorkBuddyTransportError flagged `timeout: true`.
 */
export async function fetchTimed(url, init, { timeoutMs = DEFAULT_TIMEOUT_MS, signal, fetchImpl = fetch } = {}) {
  const timeoutSignal = AbortSignal.timeout(timeoutMs)
  const combined = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal
  try {
    return await fetchImpl(url, { ...init, signal: combined })
  } catch (error) {
    if (signal?.aborted) throw signal.reason ?? error
    const name = error?.name ?? ''
    const code = error?.cause?.code ?? error?.code ?? ''
    if (name === 'TimeoutError' || timeoutSignal.aborted) {
      throw new WorkBuddyTransportError(`请求 WorkBuddy 超时（${timeoutMs} ms）`, { timeout: true, code, cause: error })
    }
    const detail = error?.cause?.message || error?.message || String(error)
    throw new WorkBuddyTransportError(`无法连接 WorkBuddy：${detail}${code ? `（${code}）` : ''}`, { code, cause: error })
  }
}

/** Parse a WorkBuddy JSON envelope `{code, msg, data, requestId?}` and throw on failure. */
export function unwrapEnvelope(site, res, text) {
  let env = {}
  try {
    env = JSON.parse(text)
  } catch {
    env = {}
  }
  if (!env || typeof env !== 'object') env = {}
  const code = Number.parseInt(env.code, 10) || 0
  const msg = typeof env.msg === 'string' ? env.msg : typeof env.message === 'string' ? env.message : ''
  const requestId = typeof env.requestId === 'string' ? env.requestId : ''
  if (!res.ok) {
    const why = msg || env.error?.message || text.slice(0, 200).trim() || res.statusText || 'request failed'
    throw new WorkBuddyError(
      `${site.name}：${why}（HTTP ${res.status}${env.code ? `，code ${env.code}` : ''}）`,
      { code, status: res.status, msg: why, requestId },
    )
  }
  if (code !== 0) {
    throw new WorkBuddyError(
      `${site.name}：${msg || 'error'}（code ${code}）`,
      { code, status: res.status, msg: msg || `error ${code}`, requestId },
    )
  }
  return env.data
}

/**
 * Call one WorkBuddy JSON endpoint and return `env.data`.
 * @param {object} site - site definition
 * @param {object|null} account - account whose endpoint/domain applies (may be null for anonymous calls)
 * @param {'GET'|'POST'|'PUT'|'DELETE'} method
 * @param {string} path - path beginning with `/v...`
 * @param {{headers?: Record<string,string>, body?: unknown, signal?: AbortSignal, timeoutMs?: number, fetchImpl?: Fetch, env?: object}} [options]
 */
export async function wbCall(site, account, method, path, options = {}) {
  const { headers = {}, body, signal, timeoutMs = DEFAULT_TIMEOUT_MS, fetchImpl = fetch, env = process.env } = options
  const url = endpointOf(site, account) + path
  const versions = clientVersions(site, env)
  const res = await fetchTimed(url, {
    method,
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      'User-Agent': `WorkBuddy/${versions.app}`,
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  }, { timeoutMs, signal, fetchImpl })
  const text = await res.text()
  return unwrapEnvelope(site, res, text)
}

/** Headers identifying an authenticated account to WorkBuddy's API. */
export function accountHeaders(site, account, env = process.env) {
  const versions = clientVersions(site, env)
  const headers = {
    Authorization: `Bearer ${account.accessToken}`,
    'X-Product': 'SaaS',
    'X-IDE-Type': 'WorkBuddy',
    'User-Agent': cliUserAgent(site, env),
    'X-Requested-With': 'XMLHttpRequest',
    'X-Agent-Intent': 'craft',
    'X-Agent-Purpose': 'conversation',
    'X-IDE-Name': 'WorkBuddy',
    'X-IDE-Version': versions.app,
  }
  if (account.source === 'key') {
    headers['X-API-Key'] = account.apiKey
    headers['X-User-Id'] = account.uid ?? ''
  } else {
    headers['X-User-Id'] = account.uid ?? ''
    headers['X-Domain'] = domainOf(site, account)
  }
  const ent = typeof account.enterpriseId === 'string' ? account.enterpriseId.trim() : ''
  if (ent) {
    headers['X-Enterprise-Id'] = ent
    headers['X-Tenant-Id'] = ent
  }
  return headers
}
