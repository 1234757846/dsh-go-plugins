// A scriptable in-process WorkBuddy look-alike for the test suite.
// Tests point the plugin's `fetchImpl` at this server by rewriting the
// site origin to the mock's local URL.

import { createServer } from 'node:http'
import { gunzipSync } from 'node:zlib'

const json = (res, status, value) => {
  const text = JSON.stringify(value)
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(text) })
  res.end(text)
}

/** Build an unsigned JWT-looking token with iat/exp claims. */
export function fakeJwt({ iat = Math.floor(Date.now() / 1000), ttl = 3600, sub = 'u1' } = {}) {
  const enc = (v) => Buffer.from(JSON.stringify(v)).toString('base64url')
  return `${enc({ alg: 'none', typ: 'JWT' })}.${enc({ sub, iat, exp: iat + ttl, jti: Math.random().toString(36).slice(2) })}.sig`
}

export function readSse(text) {
  return text
    .split(/\n\n/)
    .map((block) => block.trim())
    .filter((b) => b.startsWith('data:'))
    .map((b) => b.slice(5).trim())
}

/**
 * Start a mock WorkBuddy server.
 * @param {object} [options]
 * @param {object} [options.chat] - custom chat handler `(ctx) => void`; default streams a short answer
 */
export async function startMockWorkBuddy(options = {}) {
  const state = {
    authStates: new Map(),
    pendingTokenPolls: 1,
    tokens: {
      accessToken: fakeJwt({ ttl: 7200 }),
      refreshToken: 'rt-1',
      expiresAt: Date.now() + 7200 * 1000,
      refreshExpiresAt: Date.now() + 30 * 86400 * 1000,
      domain: 'copilot.tencent.com',
      tokenType: 'Bearer',
    },
    refreshTokens: new Set(['rt-1']),
    refreshCount: 0,
    uid: 'uid-1001',
    enterpriseId: '',
    config: {
      models: [
        {
          id: 'glm-5.3',
          name: 'GLM-5.3',
          maxInputTokens: 1000000,
          maxOutputTokens: 65536,
          supportsImages: true,
          supportsReasoning: true,
          reasoning: { supportedEfforts: ['low', 'high', 'max'], defaultEffort: 'high', canDisableThinking: true },
          onlyReasoning: false,
        },
        {
          id: 'deepseek-v4.1-flash',
          name: 'DeepSeek-V4.1-Flash',
          maxInputTokens: 1000000,
          maxOutputTokens: 128000,
          supportsImages: false,
          supportsReasoning: true,
          reasoning: { supportedEfforts: ['low', 'high'], defaultEffort: 'high' },
          onlyReasoning: true,
        },
        {
          id: 'deepseek-v4.1-flash-sg',
          name: 'DeepSeek-V4.1-Flash',
          maxInputTokens: 1000000,
          supportsReasoning: true,
          reasoning: { supportedEfforts: ['low', 'high'], defaultEffort: 'high' },
          onlyReasoning: true,
        },
      ],
      agents: [{ name: 'cli', models: ['glm-5.3', 'deepseek-v4.1-flash', 'deepseek-v4.1-flash-sg'] }],
    },
    requests: [],
    chats: [],
    tokenPolls: 0,
  }

  const chatHandler = options.chat ?? defaultChat

  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://mock')
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    let raw = Buffer.concat(chunks)
    if (req.headers['content-encoding'] === 'gzip' && raw.length > 0) raw = gunzipSync(raw)
    const text = raw.toString('utf8')
    let body = null
    try {
      body = text ? JSON.parse(text) : null
    } catch {
      body = null
    }
    state.requests.push({ method: req.method, path: url.pathname, query: url.search, headers: req.headers, body, text })

    if (req.method === 'POST' && url.pathname === '/v2/plugin/auth/state') {
      state.authStates.set('st-1', { polls: 0 })
      json(res, 200, { code: 0, msg: 'ok', data: { state: 'st-1', authUrl: 'https://login.example.test/authorize?app=wb' } })
      return
    }
    if (req.method === 'GET' && url.pathname === '/v2/plugin/auth/token') {
      state.tokenPolls++
      if (state.pendingTokenPolls > 0) {
        state.pendingTokenPolls--
        json(res, 200, { code: 11217, msg: 'login not finished' })
        return
      }
      json(res, 200, { code: 0, msg: 'ok', data: state.tokens })
      return
    }
    if (req.method === 'GET' && url.pathname === '/v2/plugin/login/account') {
      json(res, 200, { code: 0, msg: 'ok', data: { uid: state.uid, nickname: '测试用户', type: state.enterpriseId ? 'enterprise' : 'personal', enterpriseId: state.enterpriseId } })
      return
    }
    if (req.method === 'GET' && url.pathname === '/v2/plugin/accounts') {
      json(res, 200, { code: 0, msg: 'ok', data: { accounts: state.enterpriseId ? [{ uid: state.uid, enterpriseId: state.enterpriseId, enterpriseName: '测试企业', type: 'enterprise', lastLogin: true }] : [] } })
      return
    }
    if (req.method === 'POST' && url.pathname === '/v2/plugin/auth/token/refresh') {
      const token = req.headers['x-refresh-token']
      if (!token || !state.refreshTokens.has(token)) {
        json(res, 200, { code: 12153, msg: 'refresh token revoked' })
        return
      }
      state.refreshTokens.delete(token)
      state.refreshCount++
      const next = {
        accessToken: fakeJwt({ ttl: 7200, sub: `u${state.refreshCount}` }),
        refreshToken: `rt-${state.refreshCount + 1}`,
        expiresAt: Date.now() + 7200 * 1000,
        refreshExpiresAt: Date.now() + 30 * 86400 * 1000,
        domain: state.tokens.domain,
        tokenType: 'Bearer',
      }
      state.refreshTokens.add(next.refreshToken)
      state.tokens = next
      json(res, 200, { code: 0, msg: 'ok', data: next })
      return
    }
    if (req.method === 'GET' && url.pathname === '/v3/config') {
      if (req.headers.authorization !== `Bearer ${state.tokens.accessToken}`) {
        json(res, 401, { code: 401, msg: 'unauthorized' })
        return
      }
      json(res, 200, { code: 0, msg: 'ok', data: state.config })
      return
    }
    if (req.method === 'POST' && url.pathname === '/v2/chat/completions') {
      state.chats.push({ headers: req.headers, body })
      chatHandler({ req, res, body, state, text })
      return
    }
    json(res, 404, { code: 404, msg: `no mock for ${req.method} ${url.pathname}` })
  })

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  const baseUrl = `http://127.0.0.1:${port}`

  /** A fetch that sends every WorkBuddy origin to this mock. */
  const fetchImpl = (input, init) => {
    const target = typeof input === 'string' ? input : input.url
    const rewritten = target.replace(/^https:\/\/(copilot\.tencent\.com|www\.workbuddy\.ai)/, baseUrl)
    return fetch(rewritten, init)
  }

  return {
    state,
    baseUrl,
    fetchImpl,
    close: () => new Promise((resolve) => server.close(resolve)),
  }
}

/** Default chat handler: streams a reasoning block, text, and an optional tool call. */
export function defaultChat({ res, body }) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache' })
  const send = (value) => res.write(`data: ${typeof value === 'string' ? value : JSON.stringify(value)}\n\n`)
  send({ choices: [{ delta: { role: 'assistant', reasoning_content: '思考中…' } }] })
  send({ choices: [{ delta: { content: '你好，', extra_fields: { reasoning_signature: 'sig-1', nested: { a: 1 } } } }] })
  send({ choices: [{ delta: { content: '我是 WorkBuddy。' } }] })
  send({ choices: [{ delta: {}, finish_reason: 'stop' }] })
  send({ choices: [], usage: { prompt_tokens: 120, completion_tokens: 30, total_tokens: 150, prompt_tokens_details: { cached_tokens: 20 } } })
  send('[DONE]')
  res.end()
}
