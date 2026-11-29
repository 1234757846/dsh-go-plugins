// Embedded OpenAI-compatible aggregation gateway.
//
// Runs INSIDE the dsh-go engine as part of the local-aggregate plugin: no
// separate process, no port 7874 service to keep alive. The plugin "is" the
// gateway. It fronts the WorkBuddy gateway on 127.0.0.1:7863 (which already
// holds the 3-account pool) and guarantees that a rate-limit / quota /
// permission failure transparently moves to the next account with the SAME
// model id and request body.
import http from 'node:http'
import { bytesOf, config, json, shouldRotate, upstreamKey } from './config.js'
import { accounts, models, prefer, resumeAll, usage } from './pool.js'

const STATUS = { startedAt: 0, routed: 0, rotated: 0, failed: 0, lastRotation: null }

export function stats() {
  return { ...STATUS, startedAt: STATUS.startedAt || Date.now() }
}

function readBody(req, limit = 64 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > limit) { reject(new Error('body too large')); req.destroy(); return }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks)))
    req.on('error', reject)
  })
}

function proxyHeaders(req) {
  return {
    'content-type': req.headers['content-type'] || 'application/json',
    authorization: `Bearer ${upstreamKey()}`,
    ...(req.headers.accept ? { accept: req.headers.accept } : {}),
  }
}

function writeUpstream(res, upstream) {
  const headers = {}
  for (const [name, value] of upstream.headers) {
    if (name.toLowerCase() === 'content-length' || name.toLowerCase() === 'transfer-encoding') continue
    headers[name] = value
  }
  res.writeHead(upstream.status, headers)
  return upstream.body
}

async function streamTo(res, readable) {
  if (!readable) { res.end(); return }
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

async function forward(pathAndQuery, method, headers, body, timeoutMs) {
  return fetch(`http://127.0.0.1:7863${pathAndQuery}`, {
    method,
    headers,
    body: ['GET', 'HEAD'].includes(method) ? undefined : body,
    signal: AbortSignal.timeout(timeoutMs),
    duplex: 'half',
  })
}

export function createServer() {
  const cfg = config()
  return http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`)
    const p = url.pathname

    if (p === '/healthz') {
      json(res, 200, { healthy: true, service: 'wb-aggregate-embedded', virtualKeyRequired: cfg.virtualKey !== '', ...stats() })
      return
    }
    if (p === '/v1/models' || p === '/models') {
      try {
        const list = await models()
        json(res, 200, {
          object: 'list',
          data: list.map((m) => ({
            id: m.id, object: 'model', owned_by: 'wb-aggregate',
            name: m.name, context_length: m.context_length,
            supports_images: m.supports_images, supports_reasoning: m.supports_reasoning,
            supports_tool_call: m.supports_tool_call,
          })),
        })
      } catch (e) { json(res, 502, { error: { message: String(e?.message ?? e), type: 'api_error' } }) }
      return
    }
    if (p === '/stats') {
      try {
        const [pool, used] = await Promise.all([accounts(), usage()])
        json(res, 200, { ...stats(), accounts: pool, usage: used })
      } catch (e) { json(res, 502, { error: { message: String(e?.message ?? e), type: 'api_error' } }) }
      return
    }

    const supplied = String(req.headers.authorization ?? '').replace(/^Bearer\s+/i, '').trim()
    if (cfg.virtualKey !== '' && supplied !== cfg.virtualKey) {
      json(res, 401, { error: { message: 'invalid virtual key', type: 'api_error' } })
      return
    }

    const body = await readBody(req).catch(() => null)
    if (body === null) { json(res, 400, { error: { message: 'invalid body', type: 'api_error' } }); return }
    const bodyBytes = bytesOf(body)
    const headers = proxyHeaders(req)

    STATUS.routed += 1
    const pool = await accounts()
    const usable = pool.filter((e) => !e.disabled && !e.cooling)
    const order = usable.length > 0 ? usable.map((e) => e.uid) : ['']
    const maxAttempts = cfg.rotate ? order.length : 1

    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      const uid = order[attempt % order.length]
      if (uid !== '' && attempt > 0) await prefer(uid)
      let upstream
      try {
        upstream = await forward(`${p}${url.search}`, req.method, headers, bodyBytes, cfg.timeoutMs)
      } catch (e) {
        json(res, 502, { error: { message: `upstream unreachable: ${String(e?.message ?? e)}`, type: 'api_error' } })
        return
      }
      const text = await upstream.clone().text().catch(() => '')
      if (upstream.ok || !shouldRotate(upstream.status, text)) {
        await streamTo(res, writeUpstream(res, upstream))
        return
      }
      STATUS.rotated += 1
      STATUS.lastRotation = { at: Date.now(), from: uid, status: upstream.status, path: p, attempt: attempt + 1 }
      await upstream.arrayBuffer().catch(() => {})
    }

    STATUS.failed += 1
    json(res, 502, {
      error: { message: `all ${maxAttempts} account(s) failed for ${p}`, type: 'api_error', code: 'all_accounts_failed' },
    })
  })
}

/** Start the embedded gateway; returns a stop function. */
export function startEmbedded() {
  const cfg = config()
  const server = createServer()
  STATUS.startedAt = Date.now()
  server.listen(cfg.port, cfg.host, () => {
    process.stdout.write(`[local-aggregate] gateway on http://${cfg.host}:${cfg.port}\n`)
  })
  // 常驻服务不阻止进程退出（插件检查器、引擎热重载都能正常结束）。
  server.unref?.()
  server.on('error', (error) => {
    process.stderr.write(`[local-aggregate] gateway listen failed: ${String(error?.message ?? error)}\n`)
  })
  return () => {
    server.close()
    void resumeAll().catch(() => {})
  }
}
