// 插件自带的 WorkBuddy 网关：OpenAI 兼容的 /v1 接口 + 登录/签到/额度管理。
// 只监听 127.0.0.1:7876；账号来自 lib/wbgate/auth.js 的本地凭证文件。
import http from 'node:http'
import { listAccounts, loginPoll, loginStart, removeAccount } from './auth.js'
import { chatStream, checkin, credits, fetchModels } from './upstream.js'

const PORT = 7876
const HOST = '127.0.0.1'
const VIRTUAL_KEY = process.env.WB_KIT_KEY ?? ''

const cache = {
  models: { at: 0, list: [] },
  accounts: new Map(), // uid -> { remain, total, at }
  checking: new Set(),
  cursor: 0,
  pendingLogin: null, // { state, realm, at }
}

function json(res, status, value) {
  const body = JSON.stringify(value)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
  })
  res.end(body)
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
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8')
      if (text.trim() === '') return resolve({})
      try {
        resolve(JSON.parse(text))
      } catch {
        reject(new Error('invalid json'))
      }
    })
    req.on('error', reject)
  })
}

function authorized(req) {
  if (VIRTUAL_KEY === '') return true
  const header = String(req.headers.authorization ?? '')
  return header === `Bearer ${VIRTUAL_KEY}`
}

/** 刷新所有账号的额度（失败保留旧值）。 */
async function refreshCredits(force = false) {
  const accounts = listAccounts()
  await Promise.all(accounts.map(async (account) => {
    const old = cache.accounts.get(account.uid)
    if (!force && old && Date.now() - old.at < 60_000) return
    const result = await credits(account).catch(() => ({ ok: false }))
    cache.accounts.set(account.uid, {
      remain: result.ok ? result.remain : old?.remain,
      total: result.ok ? result.total : old?.total,
      at: Date.now(),
    })
  }))
}

async function modelsFor(account) {
  if (Date.now() - cache.models.at < 5 * 60_000 && cache.models.list.length > 0) return cache.models.list
  const list = await fetchModels(account)
  cache.models = { at: Date.now(), list }
  return list
}

function pickAccount(exclude = new Set()) {
  const accounts = listAccounts().filter((account) => !exclude.has(account.uid))
  if (accounts.length === 0) return undefined
  const account = accounts[cache.cursor % accounts.length]
  cache.cursor = (cache.cursor + 1) % Math.max(accounts.length, 1)
  return account
}

function toOpenAIModel(model) {
  return {
    id: model.id,
    object: 'model',
    owned_by: 'workbuddy',
    name: model.name,
    context_length: model.contextWindow,
    max_output_tokens: model.maxTokens,
    credits: model.credits,
    description: model.description,
    supports_images: model.supportsImages,
    supports_reasoning: model.supportsReasoning,
    supports_tool_call: model.supportsToolCall,
    reasoning_default_effort: model.defaultEffort,
  }
}

async function handleChat(req, res) {
  const body = await readBody(req)
  const tried = new Set()
  let lastStatus = 502
  let lastText = ''
  while (true) {
    const account = pickAccount(tried)
    if (account === undefined) break
    tried.add(account.uid)
    let upstream
    try {
      upstream = await chatStream(account, body)
    } catch (error) {
      lastText = String(error?.message ?? error)
      continue
    }
    if (upstream.ok) {
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
      })
      try {
        for await (const chunk of upstream.body) res.write(chunk)
      } catch {}
      res.end()
      return
    }
    lastStatus = upstream.status
    lastText = await upstream.text().catch(() => '')
    // 账号问题才换号；请求体本身有问题（400/11101）直接透传。
    if (![401, 403, 408, 409, 429].includes(upstream.status) && upstream.status < 500) break
  }
  json(res, lastStatus, {
    error: { message: lastText.slice(0, 500) || '所有 WorkBuddy 账号都失败了', type: 'upstream_error' },
  })
}

async function handle(req, res) {
  if (req.method === 'GET' && (req.url === '/health' || req.url === '/')) {
    return json(res, 200, { ok: true, service: 'dsh-kit-workbuddy-gateway', accounts: listAccounts().length })
  }
  if (req.url === '/v1/models' && req.method === 'GET') {
    if (!authorized(req)) return json(res, 401, { error: { message: 'unauthorized' } })
    const account = pickAccount()
    if (account === undefined) return json(res, 503, { error: { message: '还没有登录 WorkBuddy 账号' } })
    const list = await modelsFor(account)
    return json(res, 200, { object: 'list', data: list.map(toOpenAIModel) })
  }
  if (req.url === '/v1/chat/completions' && req.method === 'POST') {
    if (!authorized(req)) return json(res, 401, { error: { message: 'unauthorized' } })
    if (listAccounts().length === 0) return json(res, 503, { error: { message: '还没有登录 WorkBuddy 账号' } })
    return handleChat(req, res)
  }
  if (req.url === '/panel/api/overview' && req.method === 'GET') {
    await refreshCredits()
    const accounts = listAccounts().map((account) => ({
      uid: account.uid,
      nickname: account.nickname,
      realm: account.realm ?? 'cn',
      ...(cache.accounts.get(account.uid) ?? {}),
    }))
    return json(res, 200, { accounts, gateway: `http://${HOST}:${PORT}/v1` })
  }
  if (req.url === '/panel/api/login/start' && req.method === 'POST') {
    const body = await readBody(req)
    const started = await loginStart(body?.realm === 'global' ? 'global' : 'cn')
    cache.pendingLogin = { state: started.state, realm: started.realm, at: Date.now() }
    return json(res, 200, started)
  }
  if (req.url === '/panel/api/login/poll' && req.method === 'GET') {
    const pending = cache.pendingLogin
    if (pending === null) return json(res, 200, { done: false, message: '请先发起登录' })
    if (Date.now() - pending.at > 10 * 60_000) {
      cache.pendingLogin = null
      return json(res, 200, { done: false, message: '授权超时，请重新发起' })
    }
    const result = await loginPoll(pending.state, pending.realm)
    if (result.done) {
      cache.pendingLogin = null
      await refreshCredits(true)
      return json(res, 200, { done: true, account: { uid: result.account.uid, nickname: result.account.nickname } })
    }
    return json(res, 200, { done: false, message: '等待在浏览器里完成授权' })
  }
  if (req.url === '/panel/api/checkin' && req.method === 'POST') {
    const accounts = listAccounts()
    const results = []
    for (const account of accounts) {
      const result = await checkin(account).catch((error) => ({ ok: false, message: String(error?.message ?? error) }))
      results.push({ uid: account.uid, ...result })
    }
    await refreshCredits(true)
    return json(res, 200, { results })
  }
  if (req.url.startsWith('/panel/api/accounts/') && req.method === 'POST') {
    const uid = decodeURIComponent(req.url.slice('/panel/api/accounts/'.length).split('/')[0])
    return json(res, 200, { removed: removeAccount(uid) })
  }
  return json(res, 404, { error: { message: 'not found' } })
}

/** 启动插件网关；返回停止函数。 */
export function startWorkbuddyGateway() {
  const server = http.createServer((req, res) => {
    handle(req, res).catch((error) => {
      try {
        json(res, 502, { error: { message: String(error?.message ?? error) } })
      } catch {}
    })
  })
  server.listen(PORT, HOST, () => {
    process.stdout.write(`[local-dsh-kit] workbuddy gateway on http://${HOST}:${PORT}/v1\n`)
  })
  server.on('error', (error) => {
    process.stderr.write(`[local-dsh-kit] workbuddy gateway listen failed: ${String(error?.message ?? error)}\n`)
  })
  server.unref?.()
  return () => server.close()
}

export const WORKBUDDY_BASE_URL = `http://${HOST}:${PORT}/v1`
