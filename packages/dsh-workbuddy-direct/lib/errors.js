// Error types and classification shared by auth, chat, adapter and gateway.

/** Error raised for a refusal or failure answered by WorkBuddy's API. */
export class WorkBuddyError extends Error {
  /**
   * @param {string} message - human-readable description (includes the site name and WorkBuddy's words).
   * @param {object} [info]
   * @param {number} [info.code] - WorkBuddy envelope code (`env.code`), 0 when none.
   * @param {number} [info.status] - HTTP status, 0 when the request never got a response.
   * @param {string} [info.msg] - WorkBuddy's own message (`env.msg`).
   * @param {string} [info.requestId] - WorkBuddy request id when the envelope carries one.
   * @param {'expired'|'required'} [info.signIn] - sign-in state the failure implies.
   * @param {string} [info.hint] - actionable hint appended for the user.
   * @param {unknown} [info.cause]
   */
  constructor(message, info = {}) {
    super(message, info.cause === undefined ? undefined : { cause: info.cause })
    this.name = 'WorkBuddyError'
    this.code = info.code ?? 0
    this.status = info.status ?? 0
    this.msg = info.msg ?? ''
    this.requestId = info.requestId ?? ''
    this.signIn = info.signIn
    this.hint = info.hint
  }
}

/** Network/transport failure (fetch rejected before any HTTP response). */
export class WorkBuddyTransportError extends Error {
  constructor(message, info = {}) {
    super(message, info.cause === undefined ? undefined : { cause: info.cause })
    this.name = 'WorkBuddyTransportError'
    this.code = info.code ?? ''
    this.timeout = info.timeout === true
  }
}

const REFUSED_REFRESH = /invalid_grant|refresh token revoked|refresh token (?:is )?(?:invalid|expired)|token revoked/i

/** Whether WorkBuddy's answer says the stored sign-in is gone for good. */
export function isSignInGone(error) {
  if (!(error instanceof WorkBuddyError)) return false
  if (error.signIn === 'expired') return true
  if (error.code === 12153) return true
  return REFUSED_REFRESH.test(`${error.msg} ${error.message}`)
}

/** Whether WorkBuddy refused a refresh token (as opposed to a transient failure). */
export function isRefreshRefused(error) {
  if (!(error instanceof WorkBuddyError)) return false
  if (error.code === 12153) return true
  return error.status === 401 || error.status === 403 || REFUSED_REFRESH.test(`${error.msg} ${error.message}`)
}

const CONTEXT_OVERFLOW = /prompt is too long|context (?:length|window)|maximum context|too many tokens|exceeds? (?:the )?(?:model'?s? )?(?:maximum|context|token)|input is too long|reduce the length/i
const RATE_LIMIT = /rate.?limit|too many requests|请求过于频繁|qps/i
const INSUFFICIENT = /insufficient|quota|balance|credit|积分|余额|点数/i

/**
 * Map an error to a DeepSeek Harness `BuiltinLlmFailureCode` string.
 * @param {unknown} error
 * @returns {string}
 */
export function failureCodeOf(error) {
  if (error?.llmCode) return error.llmCode
  if (error?.name === 'AbortError' || error?.code === 'ABORT_ERR') return 'ABORTED'
  if (error instanceof WorkBuddyTransportError) return error.timeout ? 'TIMEOUT' : 'TRANSPORT'
  if (error instanceof WorkBuddyError) {
    if (error.signIn === 'expired' || error.signIn === 'required') return 'ACCOUNT_SIGN_IN_REQUIRED'
    const status = error.status
    const text = `${error.msg} ${error.message}`
    if (status === 401 || status === 403) return 'AUTH'
    if (status === 429 || RATE_LIMIT.test(text)) return 'RATE_LIMIT'
    if (CONTEXT_OVERFLOW.test(text)) return 'CONTEXT_WINDOW_EXCEEDED'
    if (INSUFFICIENT.test(text)) return 'QUOTA'
    if (status >= 500) return 'SERVER'
    if (status >= 400) return 'INVALID_REQUEST'
    if (error.code) return 'INVALID_REQUEST'
    return 'UNKNOWN'
  }
  if (error?.name === 'TimeoutError') return 'TIMEOUT'
  if (error instanceof TypeError) return 'TRANSPORT'
  return 'UNKNOWN'
}

/** Best-effort HTTP status carried by an error, for `LlmError` options. */
export function statusOf(error) {
  const s = Number(error?.status)
  return Number.isInteger(s) && s >= 100 && s <= 599 ? s : undefined
}

/** Best-effort `ProviderRequestId` carried by an error. */
export function requestIdOf(error) {
  const id = typeof error?.requestId === 'string' ? error.requestId.trim() : ''
  return id || undefined
}
