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

/** One model as the gateway describes it, flattened. */
function modelOf(entry) {
  const efforts = Array.isArray(entry.reasoning_supported_efforts)
    ? entry.reasoning_supported_efforts.filter((name) => typeof name === 'string' && name !== 'off')
    : []
  return {
    id: String(entry.id ?? ''),
    name: typeof entry.name === 'string' && entry.name !== '' ? entry.name : String(entry.id ?? ''),
    credits: typeof entry.credits === 'string' ? entry.credits : '',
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
  return { online: true, models, latencyMs: Date.now() - started }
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
export async function testChat(model) {
  const key = apiKey()
  if (key === '') return { ok: false, message: 'missing-key', latencyMs: 0 }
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
      signal: AbortSignal.timeout(45000),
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
