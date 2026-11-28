// Talks to the WorkBuddy gateway running on this phone: an OpenAI-compatible
// server the WorkBuddy console app exposes on loopback. No SDK, plain fetch.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
let YAML
function yaml() {
  YAML ??= require('../vendor/yaml/index.js')
  return YAML
}

export const DEFAULT_BASE_URL = 'http://127.0.0.1:7863/v1'
export const API_KEY_ENV = 'WORKBUDDY_API_KEY'

/** Gateway base URL, trailing slash trimmed. */
export function baseURL() {
  const raw = process.env.WORKBUDDY_BASE_URL || DEFAULT_BASE_URL
  return raw.replace(/\/+$/, '')
}

/** Where this host keeps its DSH home. */
export function dshHome() {
  const fromEnv = process.env.DSH_HOME
  if (fromEnv && fs.existsSync(fromEnv)) return fromEnv
  return path.join(os.homedir(), '.dsh')
}

/**
 * The gateway key: an explicit env var first, then the credential reference
 * the profile already resolves (WORKBUDDY_API_KEY in the credentials file).
 */
export function apiKey() {
  const fromEnv = (process.env[API_KEY_ENV] || '').trim()
  if (fromEnv !== '') return fromEnv
  for (const file of [path.join(dshHome(), '.credentials.yaml')]) {
    let text
    try {
      text = fs.readFileSync(file, 'utf8')
    } catch {
      continue
    }
    try {
      const doc = yaml().parse(text)
      const ref = doc?.refs?.[API_KEY_ENV]
      if (typeof ref === 'string' && ref.trim() !== '') return ref.trim()
    } catch {
      const hit = text.match(new RegExp(`^\\s*${API_KEY_ENV}:\\s*(\\S+)\\s*$`, 'm'))
      if (hit) return hit[1]
    }
  }
  return ''
}

/**
 * The console's promo block: some models keep their list price but bill less
 * (or nothing) while a campaign runs. /v1/models drops these fields, so they
 * have to come from /panel/api/models.
 */
function promoOf(entry) {
  const factor = Number(entry.promo_factor)
  const credits = typeof entry.promo_credits === 'string' ? entry.promo_credits.trim() : ''
  const label = typeof entry.promo_label === 'string' ? entry.promo_label.trim() : ''
  const note = typeof entry.promo_note === 'string' ? entry.promo_note.trim() : ''
  if (!Number.isFinite(factor) && credits === '' && label === '' && note === '') return null
  return {
    credits,
    factor: Number.isFinite(factor) ? factor : undefined,
    label,
    note,
  }
}

/** One model as the gateway describes it, flattened. */
function modelOf(entry) {
  const efforts = Array.isArray(entry.reasoning_supported_efforts)
    ? entry.reasoning_supported_efforts.filter((name) => typeof name === 'string' && name !== 'off')
    : []
  const promo = promoOf(entry)
  return {
    id: String(entry.id ?? ''),
    name: typeof entry.name === 'string' && entry.name !== '' ? entry.name : String(entry.id ?? ''),
    credits: typeof entry.credits === 'string' ? entry.credits : '',
    promo,
    contextWindow: Number.isInteger(entry.context_length) ? entry.context_length : undefined,
    maxTokens: Number.isInteger(entry.max_output_tokens) ? entry.max_output_tokens : undefined,
    images: entry.supports_images === true,
    reasoning: entry.supports_reasoning === true && efforts.length > 0 ? efforts : [],
    tools: entry.supports_tool_call === true,
  }
}

/**
 * Ask the gateway for its catalog.
 * @returns {Promise<{online: boolean, models: Array, latencyMs?: number, error?: string}>}
 */
export async function probe(signal) {
  const key = apiKey()
  if (key === '') return { online: false, models: [], error: 'missing-key' }
  const started = Date.now()
  let response
  try {
    response = await fetch(`${baseURL()}/models`, {
      headers: { Authorization: `Bearer ${key}` },
      signal: signal ?? AbortSignal.timeout(6000),
    })
  } catch (error) {
    return { online: false, models: [], error: error?.name === 'TimeoutError' ? 'timeout' : 'offline' }
  }
  if (response.status === 401 || response.status === 403) {
    return { online: false, models: [], error: 'bad-key' }
  }
  if (!response.ok) {
    return { online: false, models: [], error: `http-${response.status}` }
  }
  let body
  try {
    body = await response.json()
  } catch {
    return { online: false, models: [], error: 'bad-json' }
  }
  const raw = Array.isArray(body?.data) ? body.data : []
  const models = raw.map(modelOf).filter((model) => model.id !== '')
  await mergePanel(models, signal)
  return { online: true, models, latencyMs: Date.now() - started }
}

/**
 * Fold the console's own catalog into the OpenAI view: it carries the promo
 * block (限时免费) that /v1/models leaves out, and the label that says whether
 * a model really costs credits. Best effort: a failure leaves the list as is.
 * @param {Array} models - entries built from /v1/models, mutated in place.
 */
async function mergePanel(models, signal) {
  if (models.length === 0) return
  let catalog
  try {
    const response = await fetch(`${baseURL().replace(/\/v1$/, '')}/panel/api/models`, {
      headers: { Authorization: `Bearer ${apiKey()}` },
      signal: signal ?? AbortSignal.timeout(6000),
    })
    if (!response.ok) return
    const body = await response.json()
    catalog = Array.isArray(body?.models) ? body.models : []
  } catch {
    return
  }
  const byId = new Map(catalog.map((entry) => [String(entry?.id ?? ''), entry]))
  for (const model of models) {
    const entry = byId.get(model.id)
    if (entry === undefined) continue
    const promo = promoOf(entry)
    if (promo !== null) model.promo = promo
    // The panel keeps the same "x0.00" spelling; it is the price list, so keep
    // /v1/models when the panel leaves it blank (routing aliases do).
    if (typeof entry.credits === 'string' && entry.credits.trim() !== '') model.credits = entry.credits.trim()
  }
}

/**
 * The console's own account view (credits, whether today's check-in landed).
 * @returns {Promise<{ok: boolean, accounts: Array, error?: string}>}
 */
export async function overview() {
  const key = apiKey()
  if (key === '') return { ok: false, accounts: [], error: 'missing-key' }
  try {
    const response = await fetch(`${baseURL().replace(/\/v1$/, '')}/panel/api/overview`, {
      headers: { Authorization: `Bearer ${key}` },
      signal: AbortSignal.timeout(8000),
    })
    if (!response.ok) return { ok: false, accounts: [], error: `http-${response.status}` }
    const body = await response.json()
    const accounts = Array.isArray(body?.accounts) ? body.accounts : []
    return { ok: true, accounts }
  } catch (error) {
    return { ok: false, accounts: [], error: error?.name === 'TimeoutError' ? 'timeout' : 'offline' }
  }
}

/**
 * Check one account in (the console's own per-account action: fast, answers
 * with the new credit balance and the upstream message).
 * @returns {Promise<{ok: boolean, done?: boolean, message?: string, credits?: number, total?: number, error?: string}>}
 */
export async function checkin(uid) {
  const key = apiKey()
  if (key === '') return { ok: false, error: 'missing-key' }
  if (typeof uid !== 'string' || uid === '') return { ok: false, error: 'no-account' }
  try {
    const response = await fetch(`${baseURL().replace(/\/v1$/, '')}/panel/api/accounts/${encodeURIComponent(uid)}/checkin`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}` },
      signal: AbortSignal.timeout(30000),
    })
    const body = await response.json().catch(() => ({}))
    if (!response.ok) return { ok: false, error: `http-${response.status}`, message: body?.error }
    return {
      ok: body?.ok !== false,
      done: body?.checkin_done === true,
      message: typeof body?.checkin_message === 'string' ? body.checkin_message : '',
      credits: typeof body?.credits === 'number' ? body.credits : undefined,
      total: typeof body?.credits_total === 'number' ? body.credits_total : undefined,
    }
  } catch (error) {
    return { ok: false, error: error?.name === 'TimeoutError' ? 'timeout' : 'offline' }
  }
}

/**
 * One tiny completion, to prove the gateway really answers (not just /models).
 * @returns {Promise<{ok: boolean, message: string, latencyMs: number}>}
 */
export async function testChat(model, options = {}) {
  const key = apiKey()
  if (key === '') return { ok: false, message: 'missing-key', latencyMs: 0 }
  const timeoutMs = Number.isInteger(options.timeoutMs) && options.timeoutMs > 0
    ? options.timeoutMs
    : 45000
  const started = Date.now()
  try {
    const response = await fetch(`${baseURL()}/chat/completions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model,
        messages: [{ role: 'user', content: 'ping' }],
        max_tokens: 16,
        stream: false,
      }),
      signal: options.signal ?? AbortSignal.timeout(timeoutMs),
    })
    const latencyMs = Date.now() - started
    if (!response.ok) {
      const text = await response.text().catch(() => '')
      return { ok: false, message: `http-${response.status}${text ? ` ${text.slice(0, 60)}` : ''}`, latencyMs }
    }
    const body = await response.json().catch(() => null)
    const reply = body?.choices?.[0]?.message?.content
    return { ok: true, message: typeof reply === 'string' ? reply.slice(0, 40) : '', latencyMs }
  } catch (error) {
    return { ok: false, message: error?.name === 'TimeoutError' ? 'timeout' : 'offline', latencyMs: Date.now() - started }
  }
}

/**
 * Probe every model with one tiny completion and split the catalog into what
 * really answers and what does not. Results keep the gateway's own order.
 * @param {Array} models - entries from probe().
 * @param {{concurrency?: number, timeoutMs?: number}} [options]
 * @returns {Promise<{available: Array, unavailable: Array, checkedAt: number, durationMs: number}>}
 */
export async function checkModels(models, options = {}) {
  const concurrency = Number.isInteger(options.concurrency) && options.concurrency > 0
    ? options.concurrency
    : 2
  const timeoutMs = Number.isInteger(options.timeoutMs) && options.timeoutMs > 0
    ? options.timeoutMs
    : 18_000
  const queue = Array.isArray(models) ? [...models] : []
  const available = []
  const unavailable = []
  const started = Date.now()

  const tryOne = async (model, waitMs = 0) => {
    if (waitMs > 0) await new Promise((resolve) => setTimeout(resolve, waitMs))
    try {
      return await testChat(model.id, { timeoutMs })
    } catch (error) {
      return { ok: false, message: String(error?.message ?? 'error') }
    }
  }

  // First pass, gentle: few parallel calls.
  const worker = async () => {
    while (queue.length > 0) {
      const model = queue.shift()
      const answer = await tryOne(model)
      if (answer.ok) available.push(model)
      else unavailable.push({ model, reason: String(answer.message ?? 'error').slice(0, 80) })
    }
  }
  await Promise.all(Array.from(
    { length: Math.max(1, Math.min(concurrency, queue.length)) },
    worker,
  ))

  // Second pass, only for transient upstream errors, one at a time with a
  // pause. 503 no_model_available means "all upstream accounts are busy",
  // not "this model is gone" — retrying shortly usually succeeds.
  if (unavailable.length > 0) {
    const retry = []
    for (const entry of unavailable) {
      if (!/503|429|timeout|no_model/i.test(entry.reason)) {
        retry.push(entry)
        continue
      }
      const answer = await tryOne(entry.model, 1500)
      if (answer.ok) available.push(entry.model)
      else retry.push({ ...entry, reason: String(answer.message ?? entry.reason).slice(0, 80) })
    }
    unavailable.length = 0
    unavailable.push(...retry)
  }

  const rank = new Map(models.map((model, index) => [model.id, index]))
  available.sort((a, b) => (rank.get(a.id) ?? 0) - (rank.get(b.id) ?? 0))
  unavailable.sort((a, b) => (rank.get(a.model.id) ?? 0) - (rank.get(b.model.id) ?? 0))
  return {
    usable: available,
    unusable: unavailable,
    available,
    unavailable,
    checkedAt: Date.now(),
    durationMs: Date.now() - started,
  }
}
