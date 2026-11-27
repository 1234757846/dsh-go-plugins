// The HTTP server: an OpenAI-compatible endpoint that hides the account pool
// behind a single virtual key. On a retryable failure it asks WorkBuddy to
// prefer the next account and replays the request with the same model id.
import http from 'node:http'
import { bytesOf, config, json, shouldRotate, upstreamKey } from './config.js'
import { accounts, models, prefer, resumeAll, usage } from './pool.js'

const SELF_STATUS = Object.freeze({ startedAt: Date.now(), routed: 0, rotated: 0, failed: 0, lastRotation: null })

function readBody(req, limit = 64 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > limit) {
        reject(new Error('body too large'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks)))
    req.on('error', reject)
  })
}

async function forward(req, res, pathAndQuery, headers, body) {
  const cfg = config()
  const url = `${cfg.upstream}${pathAndQuery}`
  try {
    return await fetch(url, {
      method: req.method,
      headers,
      body: ['GET', 'HEAD'].includes(req.method) ? undefined : body,
      signal: AbortSignal.timeout(cfg.timeoutMs),
      // Never buffer an SSE stream: pipe chunks straight to the caller.
      duplex: 'half',
    })
  } catch (error) {
    json(res, 502, { error: { message: `upstream unreachable: ${String(error?.message ?? error)}`, type: 'api_error' } })
    return null
  }
}

function passthrough(res, upstream) {
  const headers = {}
  for (const [name, value] of upstream.headers) {
    if (name.toLowerCase() === 'content-length' || name.toLowerCase() === 'transfer-encoding') continue
    headers[name] = value
  }
  res.writeHead(upstream.status, headers)
  if (upstream.body === null) {
    res.end()
    return
  }
  // Node 24 streams via ReadableStream; do not convert to text (SSE must stay live).
  return upstream.body
}

async function streamTo(res, readable) {
  const reader = readable.getReader()
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (!res.destroyed) res.write(Buffer.from(value))
    }
  } finally {
    reader.releaseLock?.()
    if (!res.destroyed) res.end()
  }
}

export function createServer() {
  const cfg = config()

  return http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`)
    const p = url.pathname

    if (p === '/healthz') {
      json(res, 200, { healthy: true, service: 'wb-aggregate', virtualKeyRequired: cfg.virtualKey !== '', ...SELF_STATUS })
      return
    }
    if (p === '/v1/models' || p === '/models') {
      const list = await models()
      json(res, 200, {
        object: 'list',
        data: list.map((m) => ({
          id: m.id,
          object: 'model',
          owned_by: 'wb-aggregate',
          name: m.name,
          context_length: m.context_length,
          supports_images: m.supports_images,
          supports_reasoning: m.supports_reasoning,
          supports_tool_call: m.supports_tool_call,
        })),
      })
      return
    }
    if (p === '/stats') {
      const [pool, used] = await Promise.all([accounts(), usage()])
      json(res, 200, { ...SELF_STATUS, accounts: pool, usage: used })
      return
    }
    if (p === '/rotate') {
      const ok = await resumeAll()
      json(res, 200, { ok, message: ok ? 'all accounts resumed' : 'no key configured' })
      return
    }

    // Everything else is an OpenAI-compatible proxy that needs the virtual key.
    const auth = String(req.headers.authorization ?? '')
    const supplied = auth.replace(/^Bearer\s+/i, '').trim()
    if (cfg.verifyUpstreamKey && upstreamKey() === '') {
      json(res, 503, { error: { message: 'no WorkBuddy key configured', type: 'api_error' } })
      return
    }
    if (cfg.virtualKey !== '' && supplied !== cfg.virtualKey) {
      json(res, 401, { error: { message: 'invalid virtual key', type: 'api_error' } })
      return
    }

    const pool = await accounts()
    const usable = pool.filter((entry) => !entry.disabled && !entry.cooling)
    const order = usable.length > 0 ? usable.map((entry) => entry.uid) : ['']
    const body = await readBody(req).catch(() => null)
    if (body === null) {
      json(res, 400, { error: { message: 'invalid body', type: 'api_error' } })
      return
    }
    const bodyBytes = bytesOf(body)
    const baseHeaders = {
      'content-type': req.headers['content-type'] || 'application/json',
      authorization: `Bearer ${upstreamKey()}`,
    }
    if (req.headers['accept']) baseHeaders.accept = req.headers['accept']

    const maxAttempts = cfg.rotate ? order.length : 1
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      const uid = order[attempt % order.length]
      if (uid !== '' && attempt > 0) await prefer(uid)
      const upstream = await forward(req, res, `${p}${url.search}`, baseHeaders, bodyBytes)
      if (upstream === null) return

      if (upstream.ok || !shouldRotate(upstream.status, await upstream.clone().text().catch(() => ''))) {
        const readable = passthrough(res, upstream)
        if (readable) await streamTo(res, readable)
        return
      }
      // Retryable failure: drain and try the next account with the same body.
      await upstream.arrayBuffer().catch(() => {})
      SELF_STATUS.rotated += 1
      SELF_STATUS.lastRotation = { at: Date.now(), from: uid, status: upstream.status, path: p, attempt: attempt + 1 }
    }

    // Every account failed: return the last upstream response for honesty.
    SELF_STATUS.failed += 1
    json(res, 502, {
      error: {
        message: `all ${maxAttempts} account(s) failed for ${p}`,
        type: 'api_error',
        code: 'all_accounts_failed',
      },
    })
  })
}

export function start() {
  const cfg = config()
  const server = createServer()
  server.listen(cfg.port, cfg.host, () => {
    process.stdout.write(`wb-aggregate listening on http://${cfg.host}:${cfg.port}\n`)
  })
  const stop = async () => {
    await resumeAll().catch(() => {})
    server.close()
  }
  process.on('SIGTERM', () => { void stop().then(() => process.exit(0)) })
  process.on('SIGINT', () => { void stop().then(() => process.exit(0)) })
  return server
}
