// WorkBuddy 上游客户端：模型目录、聊天转发、签到、额度。
// 所有请求直连 copilot.tencent.com / codebuddy.cn，凭证来自插件自己的 auth 文件。
import { createHash, randomBytes } from 'node:crypto'
import { ensureFresh, realmOf } from './auth.js'

const UA = 'CLI/2.63.2 CodeBuddy/2.63.2'

function stableId(uid, purpose) {
  return createHash('sha256').update(`wb2a:${purpose}:${uid}`).digest('hex').slice(0, 36)
}

function randomHex(bytes = 16) {
  return randomBytes(bytes).toString('hex')
}

function commonHeaders(account, chat = false) {
  const r = realmOf(account)
  const headers = {
    'content-type': 'application/json',
    accept: chat ? 'application/json, text/event-stream' : 'application/json',
    'x-requested-with': 'XMLHttpRequest',
    origin: r.origin,
    referer: `${r.origin}/`,
    'user-agent': UA,
    'x-codebuddy-request': '1',
    'accept-language': account.realm === 'global' ? 'en-US' : 'zh-CN',
  }
  if (account.uid) {
    headers['x-user-id'] = account.uid
    headers['x-machine-id'] = stableId(account.uid, 'machine')
    headers['x-session-id'] = stableId(account.uid, 'session')
  }
  if (account.enterpriseId) headers['x-enterprise-id'] = account.enterpriseId
  else headers['x-no-enterprise-id'] = '1'
  if (account.domain) headers['x-domain'] = account.domain
  return headers
}

function conversationHeaders() {
  const conversation = randomHex(16)
  const message = randomHex(16)
  return {
    'x-conversation-id': conversation,
    'x-conversation-request-id': conversation,
    'x-conversation-message-id': message,
    'x-request-id': message,
    'x-root-request-id': conversation,
    'x-trace-id': conversation,
    'x-b3-traceid': conversation,
    'x-b3-spanid': message.slice(0, 16),
    'x-b3-sampled': '1',
  }
}

function billingHeaders(account) {
  const r = realmOf(account)
  const headers = {
    'content-type': 'application/json',
    accept: 'application/json',
    'x-codebuddy-request': '1',
    'accept-language': account.realm === 'global' ? 'en-US' : 'zh-CN',
    'user-agent': UA,
    ...(account.uid ? { 'x-user-id': account.uid } : {}),
  }
  if (account.enterpriseId) {
    headers['x-enterprise-id'] = account.enterpriseId
    headers['x-tenant-id'] = account.enterpriseId
  }
  if (account.domain) headers['x-domain'] = account.domain
  return headers
}

/** 非对话模型（嵌入、补全、生图生视频）从列表里滤掉。 */
function nonChat(model) {
  const id = String(model?.id ?? '').toLowerCase()
  if (id.startsWith('nes-') || id.startsWith('completion-') || id.startsWith('codewise-')) return true
  if (Number(model?.maxOutputTokens) > 0 && Number(model.maxOutputTokens) <= 256) return true
  const tags = Array.isArray(model?.tags) ? model.tags : []
  return ['text-to-image', 'image-to-image', 'text-to-video', 'image-to-video'].some((tag) => tags.includes(tag))
}

export function mapModel(entry) {
  return {
    id: String(entry.id ?? ''),
    name: String(entry.name ?? entry.id ?? ''),
    description: String(entry.descriptionZh ?? ''),
    credits: String(entry.credits ?? ''),
    contextWindow: Number(entry.maxInputTokens) || 0,
    maxTokens: Number(entry.maxOutputTokens) || 0,
    maxAllowedSize: Number(entry.maxAllowedSize) || 0,
    supportsImages: entry.supportsImages === true,
    supportsReasoning: entry.supportsReasoning === true,
    supportsToolCall: entry.supportsToolCall === true,
    onlyReasoning: entry.onlyReasoning === true,
    isDefault: entry.isDefault === true,
    tags: Array.isArray(entry.tags) ? entry.tags : [],
    reasoningEffort: entry.reasoning?.effort ?? '',
    defaultEffort: entry.reasoning?.defaultEffort ?? entry.reasoning?.effort ?? '',
    supportedEfforts: Array.isArray(entry.reasoning?.supportedEfforts) ? entry.reasoning.supportedEfforts : [],
  }
}

/** 模型目录（企业端点 /console/enterprises/personal/models）。 */
export async function fetchModels(account) {
  const fresh = await ensureFresh(account)
  const r = realmOf(fresh)
  const response = await fetch(`${r.base}/console/enterprises/personal/models`, {
    headers: { ...commonHeaders(fresh), authorization: `Bearer ${fresh.accessToken}` },
    signal: AbortSignal.timeout(20_000),
  })
  const body = await response.json().catch(() => ({}))
  if (response.status === 401) throw new Error('登录已失效，请重新登录')
  const list = body?.data?.models
  if (!Array.isArray(list) || list.length === 0) throw new Error('上游没有返回模型目录')
  return list.filter((entry) => !nonChat(entry)).map(mapModel)
}

/** 发起一次聊天（SSE），返回上游 Response；调用方负责读 body。 */
export async function chatStream(account, payload, signal) {
  const fresh = await ensureFresh(account)
  const r = realmOf(fresh)
  const response = await fetch(`${r.base}/v2/chat/completions`, {
    method: 'POST',
    headers: {
      ...commonHeaders(fresh, true),
      ...conversationHeaders(),
      authorization: `Bearer ${fresh.accessToken}`,
    },
    body: JSON.stringify({ ...payload, stream: true }),
    signal,
  })
  return response
}

/** 每日签到；已签到不算失败。 */
export async function checkin(account) {
  const fresh = await ensureFresh(account)
  const r = realmOf(fresh)
  const response = await fetch(`${r.billing}/v2/billing/meter/daily-checkin`, {
    method: 'POST',
    headers: { ...billingHeaders(fresh), authorization: `Bearer ${fresh.accessToken}` },
    body: '{}',
    signal: AbortSignal.timeout(20_000),
  })
  const body = await response.json().catch(() => ({}))
  if (response.ok && body?.code === 0) return { ok: true, message: '签到成功' }
  const message = String(body?.msg ?? `上游 ${response.status}`)
  return {
    ok: false,
    already: message.includes('已签到') || message.toLowerCase().includes('already'),
    message,
  }
}

/** 余额（get-user-resource 的套餐汇总）。 */
export async function credits(account) {
  const fresh = await ensureFresh(account)
  const r = realmOf(fresh)
  const response = await fetch(`${r.billing}/v2/billing/meter/get-user-resource`, {
    method: 'POST',
    headers: { ...billingHeaders(fresh), authorization: `Bearer ${fresh.accessToken}` },
    body: '{}',
    signal: AbortSignal.timeout(20_000),
  })
  const body = await response.json().catch(() => ({}))
  if (!response.ok || body?.code !== 0) return { ok: false, remain: undefined, total: undefined }
  const packages = body?.data?.Response?.Data?.Accounts ?? body?.Response?.Data?.Accounts ?? []
  let remain = 0
  let total = 0
  for (const pack of Array.isArray(packages) ? packages : []) {
    remain += Number(pack?.CapacityRemain) || 0
    total += Number(pack?.CapacitySize) || 0
  }
  return { ok: true, remain, total }
}
