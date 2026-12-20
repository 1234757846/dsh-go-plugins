// Open one streaming chat against WorkBuddy: auth, headers, gzip body, the
// 11128 / 11153 / 401 retries, and conversation ids.

import { gzipSync } from 'node:zlib'
import { fetchTimed, unwrapEnvelope } from './client.js'
import { endpointOf, clientVersions, cliUserAgent } from './sites.js'
import { ensureAccess } from './auth.js'
import { WorkBuddyError, WorkBuddyTransportError } from './errors.js'
import {
  unflag, hideDsh, commaPause, systemAsUser, replyAfterTools, callText, fitTools,
  systemKey, digestOf, conversationHeaders, scopeOf,
} from './rewrite.js'
import { ensureSalt, readState, writeState } from './store.js'

export const OPENAI_SDK = '7.39.0'
export const NODE_VERSION = 'v22.21.1'
const SDK_OS = { darwin: 'MacOS', win32: 'Windows', linux: 'Linux', freebsd: 'FreeBSD', openbsd: 'OpenBSD', android: 'Android' }
const SDK_ARCH = { x64: 'x64', arm64: 'arm64', arm: 'arm', ia32: 'x32', x32: 'x32' }

/** Whether a WorkBuddy error is the "unapproved channel" refusal (11128). */
export function isChannelRefusal(error) {
  if (!(error instanceof WorkBuddyError) || error.status !== 400) return false
  return error.code === 11128 || /unapproved channel|illegal api invocation/i.test(`${error.msg} ${error.message}`)
}

/** Whether a WorkBuddy error is the "conversation must end with a user message" refusal (11153). */
export function isAfterToolsRefusal(error) {
  if (!(error instanceof WorkBuddyError) || error.status !== 400) return false
  return error.code === 11153 || /must end with a user message/.test(`${error.msg} ${error.message}`)
}

/** Whether a chat model id names a custom (enterprise/local) model. */
export function isCustomModel(model) {
  return typeof model === 'string' && /^custom(-local)?:/.test(model)
}

/**
 * Build the full header set for one chat request (account, client identity,
 * chat-only headers and conversation ids).
 */
export function buildChatHeaders(site, account, chat, { env = process.env, sessionId, salt = '', scope = '', conversation } = {}) {
  const versions = clientVersions(site, env)
  const headers = {
    Authorization: `Bearer ${account.accessToken}`,
    'X-User-Id': account.uid ?? '',
    'X-Product': 'SaaS',
    'X-IDE-Type': 'WorkBuddy',
    'User-Agent': cliUserAgent(site, env),
    'X-Requested-With': 'XMLHttpRequest',
    'X-Agent-Purpose': 'conversation',
    'X-IDE-Name': 'WorkBuddy',
    'X-IDE-Version': versions.app,
    'X-Agent-Type': 'main',
    'X-Agent-Runtime': 'local-agent',
    'Accept': 'application/json',
    'Content-Type': 'application/json',
    'Content-Encoding': 'gzip',
    'X-Stainless-Retry-Count': '0',
    'X-Stainless-Timeout': '1200',
    'X-Stainless-Lang': 'js',
    'X-Stainless-Package-Version': OPENAI_SDK,
    'X-Stainless-OS': SDK_OS[process.platform] ?? (process.platform ? `Other:${process.platform}` : 'Unknown'),
    'X-Stainless-Arch': SDK_ARCH[process.arch] ?? (process.arch ? `other:${process.arch}` : 'unknown'),
    'X-Stainless-Runtime': 'node',
    'X-Stainless-Runtime-Version': NODE_VERSION,
  }
  if (isCustomModel(chat.model)) {
    delete headers['X-Agent-Intent']
  } else {
    headers['X-Agent-Intent'] = 'craft'
    headers['X-Private-Data'] = 'true'
  }
  if (account.source === 'key') {
    headers['X-API-Key'] = account.apiKey
  } else {
    const domain = account.domain || new URL(site.endpoint).host
    headers['X-Domain'] = domain
  }
  const ent = typeof account.enterpriseId === 'string' ? account.enterpriseId.trim() : ''
  if (ent) {
    headers['X-Enterprise-Id'] = ent
    headers['X-Tenant-Id'] = ent
  }
  Object.assign(headers, conversation || conversationHeaders(chat, { sessionId, salt, scope: scope || scopeOf(account) }))
  return headers
}

/**
 * WorkBuddy AI's own client sends a `growthEvent` activity mark inside the
 * chat body's `extra_vars` on every user send. The China build does not send
 * it. `conv` must be the same id the request uses as `X-Conversation-ID`.
 * @returns {boolean} whether the body changed
 */
export function withGrowth(site, chat, conv) {
  if (site?.id !== 'workbuddy-ai' || !conv || !chat || typeof chat !== 'object' || !Array.isArray(chat.messages)) return false
  const vars = chat.extra_vars && typeof chat.extra_vars === 'object' && !Array.isArray(chat.extra_vars) ? chat.extra_vars : {}
  let events = []
  if (typeof vars.growthEvent === 'string' && vars.growthEvent.trim()) {
    try {
      const value = JSON.parse(vars.growthEvent)
      events = Array.isArray(value) ? value : [value]
    } catch {
      events = []
    }
  }
  // A resend (11128 system move, 11153 tool-turn fix) uses a new conversation
  // id; replace this client's previous mark rather than accumulating stale ones.
  events = events.filter((e) => e?.eventCode !== GROWTH_SEND)
  const model = typeof chat.model === 'string' ? chat.model : ''
  events.push({
    eventCode: GROWTH_SEND,
    id: conv,
    extra: {
      inputLength: inputLengthOf(chat.messages),
      requestModelId: model,
      requestModelName: site.staticModels?.find((m) => m.id === model)?.name ?? model,
      mode: 'craft',
      command: '',
    },
  })
  chat.extra_vars = { ...vars, growthEvent: JSON.stringify(events), initiator: vars.initiator ?? 'user' }
  return true
}

const GROWTH_SEND = 'chat_request_send'

/** Length of the last user's own message text, as WorkBuddy's CLI counts it. */
function inputLengthOf(messages) {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]
    if (m?.role !== 'user') continue
    const content = m.content
    if (Array.isArray(content) && content.some((p) => p?.type === 'tool_result' || p?.type === 'tool-result')) continue
    if (typeof content === 'string') return content.length
    if (Array.isArray(content)) {
      return content.reduce((n, p) => n + ((p?.type ?? 'text') === 'text' && typeof p?.text === 'string' ? p.text.length : 0), 0)
    }
    return 0
  }
  return 0
}

/** Remember a system prompt WorkBuddy refused (so its next chats move it up front). */
function rememberRefusedSystem(stateFile, digest) {
  if (!digest) return
  try {
    const state = readState(stateFile)
    if (state.refusedSystems.includes(digest)) return
    state.refusedSystems = [...state.refusedSystems, digest].slice(-64)
    writeState(stateFile, state)
  } catch {
    // read-only home: the retry still works for this request
  }
}

/**
 * Rewrite a chat body in place for WorkBuddy (channel-check rewords, harness
 * name hiding, comma pause, kimi empty-turn fix, tool fitting, remembered
 * system-prompt move).
 * @returns {{names: Map<string,string>, systemDigest: string}}
 */
export function applyRewrites(chat, { hideHarnessName = true, state = null } = {}) {
  if (!chat || typeof chat !== 'object' || !Array.isArray(chat.messages)) return { names: new Map(), systemDigest: '' }
  unflag(chat)
  if (hideHarnessName !== false) hideDsh(chat)
  commaPause(chat)
  callText(chat)
  const digest = digestOf(systemKey(chat))
  if (digest && Array.isArray(state?.refusedSystems) && state.refusedSystems.includes(digest)) {
    systemAsUser(chat)
  }
  const fit = fitTools(chat)
  return { names: fit.names, systemDigest: digest }
}

async function postChat(site, account, chat, { env, fetchImpl, signal, timeoutMs, sessionId, salt, conversation }) {
  const url = `${endpointOf(site, account)}/v2/chat/completions`
  const headers = buildChatHeaders(site, account, chat, { env, sessionId, salt, conversation })
  const body = gzipSync(Buffer.from(JSON.stringify(chat), 'utf8'))
  const res = await fetchTimed(url, { method: 'POST', headers, body }, { timeoutMs, signal, fetchImpl })
  if (res.ok) return res
  const text = await res.text()
  throw unwrapEnvelope(site, res, text)
}

/**
 * Send one chat to WorkBuddy and resolve with the streaming 200 response,
 * applying the retry ladder:
 *   - HTTP 401 once: refresh the sign-in and resend;
 *   - 11128 (unapproved channel) once: move the system prompt into the first
 *     user message and resend (and remember it);
 *   - 11153 (must end with a user message) once: insert the empty assistant turn.
 *
 * @param {object} params
 * @param {object} params.site
 * @param {string} params.authFile
 * @param {string} params.stateFile
 * @param {object} params.chat - mutable chat body (a fresh object per request)
 * @param {object} [params.env]
 * @param {Fetch} [params.fetchImpl]
 * @param {AbortSignal} [params.signal]
 * @param {number} [params.timeoutMs]
 * @param {boolean} [params.hideHarnessName]
 * @param {string} [params.sessionId]
 * @returns {Promise<{response: Response, names: Map<string,string>, chat: object, account: object, site: object, salt: string}>}
 */
export async function openChatStream(params) {
  const {
    site, authFile, stateFile, chat,
    env = process.env, fetchImpl = fetch, signal, timeoutMs = 1200000,
    hideHarnessName = true, sessionId,
  } = params
  let account = await ensureAccess(site, { authFile, env, fetchImpl, signal })
  let { state, salt } = ensureSalt(stateFile)
  let names = new Map()
  let digest = ''
  // Rewrites always run on a private copy so a retry starts from the same input.
  const base = structuredClone(chat)
  const working = base
  const rewritten = applyRewrites(working, { hideHarnessName, state })
  names = rewritten.names
  digest = rewritten.systemDigest
  let retried401 = false
  let retriedChannel = false
  let retriedAfterTools = false

  for (;;) {
    try {
      // Derive the conversation headers once per attempt, then let WorkBuddy
      // AI's activity mark use exactly the same conversation id.
      const conversation = conversationHeaders(working, { sessionId, salt, scope: scopeOf(account) })
      withGrowth(site, working, conversation['X-Conversation-ID'] || '')
      const response = await postChat(site, account, working, { env, fetchImpl, signal, timeoutMs, sessionId, salt, conversation })
      return { response, names, chat: working, account, site, salt }
    } catch (error) {
      if (signal?.aborted) throw signal.reason ?? error
      if (!(error instanceof WorkBuddyError)) throw error
      if (error.status === 401 && account.source !== 'key' && !retried401) {
        retried401 = true
        account = await ensureAccess(site, { authFile, env, fetchImpl, signal, force: true })
        continue
      }
      if (!retriedChannel && isChannelRefusal(error)) {
        retriedChannel = true
        if (digest) {
          if (!state.refusedSystems.includes(digest)) state.refusedSystems.push(digest)
          rememberRefusedSystem(stateFile, digest)
        }
        if (systemAsUser(working)) continue
      }
      if (!retriedAfterTools && isAfterToolsRefusal(error)) {
        retriedAfterTools = true
        if (replyAfterTools(working)) continue
      }
      if (isChannelRefusal(error)) {
        throw new WorkBuddyError(
          `${error.message}。WorkBuddy 的渠道校验拒绝了提示词中的语句（11128）；可尝试更换模型，或在插件配置中保持 hideHarnessName 为 true。`,
          { code: error.code, status: error.status, msg: error.msg, requestId: error.requestId, cause: error },
        )
      }
      throw error
    }
  }
}

export { WorkBuddyError, WorkBuddyTransportError }
