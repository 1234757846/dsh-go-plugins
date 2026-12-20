// Optional local OpenAI-compatible reverse proxy for WorkBuddy.
//
//   GET  /v1/models              list both builds' models
//   GET  /health                 readiness probe
//   POST /v1/chat/completions    streaming (SSE) and non-streaming chat
//
// Model ids are either bare ("glm-5.3" -> the default provider route) or
// prefixed with the route ("workbuddy-ai/gpt-5.5"). The proxy reuses the same
// sign-in store, request rewriter and stream translator as the DSH adapter, so
// any OpenAI-style client can talk to WorkBuddy through it.

import { createServer } from 'node:http'
import { randomBytes } from 'node:crypto'
import { PROVIDERS, siteOf } from './sites.js'
import { normalizeOpenAIChat } from './request.js'
import { openChatStream } from './chat.js'
import { translateWorkBuddyStream } from './stream.js'
import { WorkBuddyError, failureCodeOf } from './errors.js'

const MAX_BODY_BYTES = 64 * 1024 * 1024
const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1', 'localhost'])

const CHAT_FIELDS = ['temperature', 'top_p', 'max_tokens', 'stop', 'tools', 'tool_choice']

function isRecord(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v)
}

function nowSeconds() {
  return Math.floor(Date.now() / 1000)
}

function completionId() {
  return `chatcmpl-${randomBytes(12).toString('hex')}`
}

/** Split an OpenAI `model` string into provider route and WorkBuddy model id. */
export function splitModel(raw, defaultProvider = 'workbuddy') {
  const text = String(raw ?? '').trim()
  for (const provider of PROVIDERS) {
    if (text.startsWith(`${provider}/`)) {
      const model = text.slice(provider.length + 1)
      if (model) return { provider, model }
    }
  }
  return { provider: PROVIDERS.includes(defaultProvider) ? defaultProvider : 'workbuddy', model: text }
}

function reasoningEffortOf(body) {
  const raw = typeof body.reasoning_effort === 'string' ? body.reasoning_effort
    : typeof body.reasoning?.effort === 'string' ? body.reasoning.effort
      : ''
  const effort = raw.trim().toLowerCase()
  if (!effort) return ''
  if (effort === 'off') return 'none'
  if (effort === 'minimal') return 'low'
  return effort
}

/** Build the WorkBuddy chat body from a normalized OpenAI request body. */
async function buildGatewayChat(request, { provider, model, catalog, signal }) {
  const chat = { model, messages: request.messages, stream: true }
  for (const key of CHAT_FIELDS) {
    if (request[key] !== undefined && request[key] !== null) chat[key] = request[key]
  }
  if (typeof request.parallel_tool_calls === 'boolean') chat.parallel_tool_calls = request.parallel_tool_calls
  let entry = null
  try {
    entry = await catalog.entry(provider, model, { signal })
  } catch {
    entry = null
  }
  const efforts = Array.isArray(entry?.efforts) ? entry.efforts : []
  let effort = reasoningEffortOf(request)
  if (effort && efforts.length > 0 && !efforts.includes(effort)) {
    const error = new Error(`模型 ${model} 不支持推理档位 "${effort}"；可选：${efforts.join(', ')}`)
    error.httpStatus = 400
    error.openaiType = 'invalid_request_error'
    error.openaiCode = 'unsupported_reasoning_effort'
    throw error
  }
  if (!effort && entry?.defaultEffort && efforts.includes(entry.defaultEffort)) effort = entry.defaultEffort
  const small = Number.isFinite(chat.max_tokens) && chat.max_tokens > 0 && chat.max_tokens <= 1024
  if (effort && !(small && effort === entry?.defaultEffort)) chat.reasoning_effort = effort
  return chat
}

/** Map a DSH TokenUsage back to OpenAI usage counters. */
function openAIUsage(usage) {
  if (!usage) return undefined
  const cached = Number(usage.cacheReadTokens) || 0
  const prompt = (Number(usage.inputTokens) || 0) + cached
  const completion = Number(usage.outputTokens) || 0
  const out = {
    prompt_tokens: prompt,
    completion_tokens: completion,
    total_tokens: Number(usage.totalTokens) || prompt + completion,
  }
  if (cached > 0) out.prompt_tokens_details = { cached_tokens: cached }
  if (Number(usage.reasoningTokens) > 0) out.completion_tokens_details = { reasoning_tokens: Number(usage.reasoningTokens) }
  return out
}

function finishReasonOf(kind) {
  if (kind === 'tool-calls') return 'tool_calls'
  if (kind === 'max-tokens') return 'length'
  if (kind === 'stop') return 'stop'
  return null
}

function describeError(error) {
  if (error?.httpStatus) {
    return {
      status: error.httpStatus,
      body: { message: error.message, type: error.openaiType || 'invalid_request_error', code: error.openaiCode || null },
    }
  }
  const code = failureCodeOf(error)
  const message = typeof error?.message === 'string' && error.message ? error.message : String(error)
  const statusByCode = {
    AUTH: 401,
    ACCOUNT_SIGN_IN_REQUIRED: 401,
    RATE_LIMIT: 429,
    QUOTA: 429,
    CONTEXT_WINDOW_EXCEEDED: 400,
    INVALID_REQUEST: 400,
    TIMEOUT: 504,
    TRANSPORT: 502,
    SERVER: 502,
    ABORTED: 499,
    CONTENT_REFUSED: 400,
    EMPTY_RESPONSE: 502,
    STREAM_CLOSED: 502,
  }
  const status = statusByCode[code] ?? (error instanceof WorkBuddyError && error.status >= 400 && error.status < 500 ? error.status : 502)
  const type = status === 401 ? 'authentication_error'
    : status === 429 ? 'rate_limit_error'
      : status >= 500 ? 'server_error' : 'invalid_request_error'
  return { status, body: { message, type, code: code === 'UNKNOWN' ? null : code } }
}

function sendJson(res, status, value, extraHeaders = {}) {
  if (res.writableEnded) return
  const text = JSON.stringify(value)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(text),
    'Cache-Control': 'no-store',
    ...extraHeaders,
  })
  res.end(text)
}

function sendError(res, status, message, type, code = null) {
  sendJson(res, status, { error: { message, type, param: null, code } })
}

function readBody(req, limit = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let bytes = 0
    req.on('data', (chunk) => {
      bytes += chunk.length
      if (bytes > limit) {
        reject(Object.assign(new Error('请求体过大'), { httpStatus: 413, openaiType: 'invalid_request_error' }))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', (error) => reject(error))
  })
}

function isLoopback(req) {
  const address = req.socket?.remoteAddress || ''
  return LOOPBACK.has(address) || address.startsWith('127.') || address === '::ffff:127.0.0.1'
}

/**
 * Create the gateway (not yet listening).
 * @param {object} options
 * @param {string} options.authFile
 * @param {string} options.stateFile
 * @param {object} options.catalog
 * @param {object} [options.env]
 * @param {Fetch} [options.fetchImpl]
 * @param {number} [options.timeoutMs]
 * @param {boolean} [options.hideHarnessName]
 * @param {string} [options.apiKey] - required Bearer key; empty means loopback only
 * @param {string} [options.defaultProvider]
 */
export function createGateway(options) {
  const {
    authFile, stateFile, catalog,
    env = process.env, fetchImpl = fetch, timeoutMs = 1200000,
    hideHarnessName = true, apiKey = '', defaultProvider = 'workbuddy',
  } = options

  const authorized = (req) => {
    if (apiKey) {
      const header = String(req.headers.authorization ?? '')
      const bearer = header.startsWith('Bearer ') ? header.slice(7).trim() : ''
      const alt = String(req.headers['x-api-key'] ?? '').trim()
      return bearer === apiKey || alt === apiKey
    }
    return isLoopback(req)
  }

  const commonHeaders = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Authorization, Content-Type, X-API-Key',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  }

  async function listModels() {
    const data = []
    for (const provider of PROVIDERS) {
      const site = siteOf(provider)
      let models = []
      try {
        models = await catalog.list(provider)
      } catch {
        models = []
      }
      for (const m of models) {
        const id = provider === defaultProvider ? m.id : `${provider}/${m.id}`
        const entry = {
          id,
          object: 'model',
          created: 0,
          owned_by: provider,
          name: m.name,
          ...(site ? { site: site.displayName } : {}),
        }
        data.push(entry)
      }
    }
    return data
  }

  async function handleModels(res, pathname) {
    if (pathname === '/v1/models') {
      sendJson(res, 200, { object: 'list', data: await listModels() }, commonHeaders)
      return true
    }
    if (pathname.startsWith('/v1/models/')) {
      const wanted = decodeURIComponent(pathname.slice('/v1/models/'.length))
      const list = await listModels()
      const hit = list.find((m) => m.id === wanted)
      if (!hit) {
        sendError(res, 404, `没有名为 ${wanted} 的模型`, 'invalid_request_error', 'model_not_found')
        return true
      }
      sendJson(res, 200, hit, commonHeaders)
      return true
    }
    return false
  }

  async function handleChat(req, res, body) {
    if (!isRecord(body) || !Array.isArray(body.messages) || body.messages.length === 0) {
      sendError(res, 400, 'messages 必须是非空数组', 'invalid_request_error')
      return
    }
    const { provider, model } = splitModel(body.model, defaultProvider)
    if (!model) {
      sendError(res, 400, '缺少 model 参数', 'invalid_request_error')
      return
    }
    const site = siteOf(provider)
    normalizeOpenAIChat(body)
    const controller = new AbortController()
    const onClose = () => {
      if (!res.writableEnded) controller.abort()
    }
    res.on('close', onClose)

    const streamRequested = body.stream === true
    const includeUsage = isRecord(body.stream_options) && body.stream_options.include_usage === true

    try {
      const chat = await buildGatewayChat(body, { provider, model, catalog, signal: controller.signal })
      const opened = await openChatStream({
        site,
        authFile,
        stateFile,
        chat,
        env,
        fetchImpl,
        signal: controller.signal,
        timeoutMs,
        hideHarnessName,
        sessionId: typeof body.user === 'string' && body.user ? body.user : undefined,
      })
      const id = completionId()
      const created = nowSeconds()
      const chunks = translateWorkBuddyStream(opened.response, {
        names: opened.names,
        hasTools: Array.isArray(opened.chat?.tools) && opened.chat.tools.length > 0,
        signal: controller.signal,
      })

      if (!streamRequested) {
        let content = ''
        let reasoning = ''
        let usage
        let reasonKind = 'stop'
        const toolByBlock = new Map()
        const toolOrder = []
        let failure = null
        for await (const chunk of chunks) {
          if (chunk.type === 'text-delta') content += chunk.text
          else if (chunk.type === 'reasoning-delta') reasoning += chunk.text
          else if (chunk.type === 'tool-call-delta') {
            let call = toolByBlock.get(chunk.index)
            if (!call) {
              call = { id: chunk.id || `call_${toolOrder.length}`, type: 'function', function: { name: '', arguments: '' } }
              toolByBlock.set(chunk.index, call)
              toolOrder.push(call)
            }
            if (chunk.id) call.id = chunk.id
            if (chunk.name) call.function.name = chunk.name
            if (chunk.argumentsDelta) call.function.arguments += chunk.argumentsDelta
          } else if (chunk.type === 'usage') usage = chunk.usage
          else if (chunk.type === 'finish') {
            if (chunk.reason?.kind === 'error' || chunk.reason?.kind === 'aborted') failure = chunk.reason
            else if (chunk.reason?.kind) reasonKind = chunk.reason.kind
          }
        }
        if (failure) {
          const info = describeError(Object.assign(new Error(failure.failure?.message || 'WorkBuddy 请求失败'), { llmCode: failure.failure?.code }))
          sendJson(res, info.status, { error: { message: info.body.message, type: info.body.type, param: null, code: failure.failure?.code || info.body.code } }, commonHeaders)
          return
        }
        const message = { role: 'assistant', content: toolOrder.length > 0 && !content ? null : content }
        if (reasoning) message.reasoning_content = reasoning
        if (toolOrder.length > 0) message.tool_calls = toolOrder
        const payload = {
          id,
          object: 'chat.completion',
          created,
          model: body.model,
          choices: [{ index: 0, message, finish_reason: finishReasonOf(reasonKind) || 'stop' }],
        }
        const u = openAIUsage(usage)
        if (u) payload.usage = u
        sendJson(res, 200, payload, commonHeaders)
        return
      }

      // Streaming: OpenAI chat.completion.chunk SSE.
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        'Connection': 'keep-alive',
        'X-Accel-Buffering': 'no',
        ...commonHeaders,
      })
      const send = (value) => {
        if (res.writableEnded) return
        res.write(`data: ${JSON.stringify(value)}\n\n`)
      }
      const chunkFor = (delta, finishReason = null) => ({
        id,
        object: 'chat.completion.chunk',
        created,
        model: body.model,
        choices: [{ index: 0, delta, finish_reason: finishReason }],
      })
      let started = false
      const toolOrdinal = new Map()
      const toolMeta = new Map()
      let usage
      let failure = null
      for await (const chunk of chunks) {
        if (chunk.type === 'text-delta' && chunk.text) {
          if (!started) {
            send(chunkFor({ role: 'assistant', content: '' }))
            started = true
          }
          send(chunkFor({ content: chunk.text }))
        } else if (chunk.type === 'reasoning-delta' && chunk.text) {
          if (!started) {
            send(chunkFor({ role: 'assistant', content: '' }))
            started = true
          }
          send(chunkFor({ reasoning_content: chunk.text }))
        } else if (chunk.type === 'tool-call-delta') {
          if (!started) {
            send(chunkFor({ role: 'assistant', content: '' }))
            started = true
          }
          let ordinal = toolOrdinal.get(chunk.index)
          const first = ordinal === undefined
          if (first) {
            ordinal = toolOrdinal.size
            toolOrdinal.set(chunk.index, ordinal)
            toolMeta.set(chunk.index, { id: chunk.id, name: chunk.name || '' })
          } else {
            const meta = toolMeta.get(chunk.index)
            if (chunk.id) meta.id = chunk.id
            if (chunk.name) meta.name = chunk.name
          }
          const meta = toolMeta.get(chunk.index)
          const call = { index: ordinal, function: { arguments: chunk.argumentsDelta || '' } }
          if (first) {
            call.id = chunk.id || meta.id
            call.type = 'function'
            call.function.name = chunk.name || meta.name || ''
          }
          send(chunkFor({ tool_calls: [call] }))
        } else if (chunk.type === 'usage') {
          usage = chunk.usage
        } else if (chunk.type === 'finish') {
          if (chunk.reason?.kind === 'error' || chunk.reason?.kind === 'aborted') {
            failure = chunk.reason
          } else {
            if (!started) {
              send(chunkFor({ role: 'assistant', content: '' }))
              started = true
            }
            send(chunkFor({}, finishReasonOf(chunk.reason?.kind) || 'stop'))
            if (includeUsage) {
              const u = openAIUsage(usage || chunk.usage)
              if (u) {
                send({
                  id,
                  object: 'chat.completion.chunk',
                  created,
                  model: body.model,
                  choices: [],
                  usage: u,
                })
              }
            }
          }
        }
      }
      if (failure) {
        send({
          error: {
            message: failure.failure?.message || 'WorkBuddy 请求失败',
            type: failure.kind === 'aborted' ? 'aborted' : 'server_error',
            param: null,
            code: failure.failure?.code || null,
          },
        })
      }
      if (!res.writableEnded) res.write('data: [DONE]\n\n')
      if (!res.writableEnded) res.end()
    } catch (error) {
      if (res.headersSent) {
        // Mid-stream failure after SSE headers: report in-band and close.
        try {
          const info = describeError(error)
          res.write(`data: ${JSON.stringify({ error: { message: info.body.message, type: info.body.type, param: null, code: info.body.code } })}\n\n`)
          res.write('data: [DONE]\n\n')
        } catch {
          // connection already gone
        }
        if (!res.writableEnded) res.end()
        return
      }
      const info = describeError(error)
      sendJson(res, info.status, { error: { message: info.body.message, type: info.body.type, param: null, code: info.body.code } }, commonHeaders)
    } finally {
      res.off('close', onClose)
    }
  }

  async function handler(req, res) {
    try {
      const url = new URL(req.url || '/', 'http://localhost')
      const { pathname } = url
      if (req.method === 'OPTIONS') {
        res.writeHead(204, commonHeaders)
        res.end()
        return
      }
      if (pathname === '/health') {
        sendJson(res, 200, { ok: true, providers: PROVIDERS, defaultProvider }, commonHeaders)
        return
      }
      if (pathname === '/' && req.method === 'GET') {
        sendJson(res, 200, {
          name: 'dsh-workbuddy-direct',
          openaiBaseURL: '/v1',
          endpoints: ['/v1/models', '/v1/chat/completions'],
          providers: PROVIDERS,
          defaultProvider,
        }, commonHeaders)
        return
      }
      if (pathname.startsWith('/v1/')) {
        if (!authorized(req)) {
          sendError(res, 401, apiKey ? 'API key 无效或缺失' : '未设置网关 API Key，只允许本机访问', 'authentication_error', 'invalid_api_key')
          return
        }
      }
      if (req.method === 'GET' && (pathname === '/v1/models' || pathname.startsWith('/v1/models/'))) {
        if (await handleModels(res, pathname)) return
      }
      if (req.method === 'POST' && pathname === '/v1/chat/completions') {
        let body
        try {
          const text = await readBody(req)
          body = text ? JSON.parse(text) : null
        } catch (error) {
          sendError(res, error.httpStatus || 400, error.httpStatus ? error.message : '请求体不是合法的 JSON', 'invalid_request_error')
          return
        }
        await handleChat(req, res, body)
        return
      }
      sendError(res, 404, `未知的接口：${req.method} ${pathname}`, 'invalid_request_error')
    } catch (error) {
      if (!res.headersSent) sendError(res, 500, `网关内部错误：${error?.message || error}`, 'server_error')
      else if (!res.writableEnded) res.end()
    }
  }

  /** @type {import('node:http').Server | null} */
  let server = null
  const sockets = new Set()

  return {
    handler,
    /**
     * Start listening.
     * @param {{host?: string, port?: number}} [listenOptions]
     * @returns {Promise<{host: string, port: number, url: string}>}
     */
    listen({ host = '127.0.0.1', port = 8787 } = {}) {
      return new Promise((resolve, reject) => {
        server = createServer((req, res) => { void handler(req, res) })
        server.keepAliveTimeout = 65000
        server.on('connection', (socket) => {
          sockets.add(socket)
          socket.on('close', () => sockets.delete(socket))
        })
        const onError = (error) => reject(error)
        server.once('error', onError)
        server.listen(port, host, () => {
          server.off('error', onError)
          // A later listener error must not crash the whole DSH process.
          server.on('error', (error) => {
            console.error(`[workbuddy] 网关监听错误：${error?.message || error}`)
          })
          const address = server.address()
          const actualPort = typeof address === 'object' && address ? address.port : port
          const shown = host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host
          resolve({ host, port: actualPort, url: `http://${shown.includes(':') ? `[${shown}]` : shown}:${actualPort}` })
        })
      })
    },
    /** Stop listening and drop open connections. */
    close() {
      return new Promise((resolve) => {
        if (!server) return resolve()
        for (const socket of sockets) socket.destroy()
        sockets.clear()
        server.close(() => resolve())
        server = null
      })
    },
    get listening() {
      return Boolean(server?.listening)
    },
  }
}

/**
 * Start a standalone gateway (used by `dsh-workbuddy serve`).
 * @param {object} options - same as {@link createGateway}, plus `host` and `port`
 * @returns {Promise<{gateway: object, host: string, port: number, url: string, close: () => Promise<void>}>}
 */
export async function startGateway(options) {
  const { host = '127.0.0.1', port = 8787, ...gatewayOptions } = options
  const gateway = createGateway(gatewayOptions)
  const info = await gateway.listen({ host, port })
  return { gateway, ...info, close: () => gateway.close() }
}
