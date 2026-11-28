// Aggregator for the WorkBuddy gateway already running on this phone.
//
// WorkBuddy (127.0.0.1:7863) fronts a pool of accounts and does its own
// load balancing. This layer adds one guarantee on top: if a request is
// rejected for rate limit / quota / permission, pick the next account and
// retry with the SAME model id, without telling the caller anything happened.
//
// No keys leave the phone: every upstream call is a plain HTTP request to the
// local WorkBuddy gateway with the caller's virtual key checked here.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const HOME = process.env.DSH_HOME?.trim() || path.join(os.homedir(), '.dsh')

export const DEFAULT_UPSTREAM = 'http://127.0.0.1:7863'
export const DEFAULT_PANEL = 'http://127.0.0.1:7863/panel/api'
export const DEFAULT_LISTEN = '127.0.0.1:7874'
export const VIRTUAL_KEY_ENV = 'WB_AGG_KEY'

export function config() {
  return {
    upstream: (process.env.WB_UPSTREAM || DEFAULT_UPSTREAM).replace(/\/+$/, ''),
    panel: (process.env.WB_PANEL || DEFAULT_PANEL).replace(/\/+$/, ''),
    host: process.env.WB_HOST || '127.0.0.1',
    port: Number.parseInt(process.env.WB_PORT || '7874', 10) || 7874,
    virtualKey: process.env[VIRTUAL_KEY_ENV] || '',
    rotate: process.env.WB_ROTATE !== '0',
    verifyUpstreamKey: process.env.WB_VERIFY_KEY === '1',
    timeoutMs: Number.parseInt(process.env.WB_TIMEOUT || '120000', 10) || 120000,
  }
}

export function upstreamKey() {
  const env = (process.env.WORKBUDDY_API_KEY || '').trim()
  if (env !== '') return env
  try {
    const file = path.join(HOME, '.credentials.yaml')
    const text = fs.readFileSync(file, 'utf8')
    const ref = text.match(new RegExp(`^\\s*WORKBUDDY_API_KEY:\\s*(\\S+)\\s*$`, 'm'))
    if (ref) return ref[1]
  } catch {}
  return ''
}

/** A failure worth rotating on: rate limit, quota, or permission. */
export function shouldRotate(status, bodyText) {
  if (status === 401 || status === 403 || status === 408 || status === 409 || status === 429) return true
  if (status >= 500 && status !== 501) return true
  const text = String(bodyText ?? '').toLowerCase()
  return [
    'rate_limit', 'rate limit', 'quota', 'insufficient', 'exhausted',
    'no_healthy_account', 'no credits', 'no credit', 'permission',
    'unauthorized', 'forbidden', 'billing_hard_limit', 'overload',
  ].some((needle) => text.includes(needle))
}

export function bytesOf(body) {
  if (body === undefined || body === null) return undefined
  if (typeof body === 'string') return body
  if (Buffer.isBuffer(body)) return body
  return JSON.stringify(body)
}

export function json(res, status, value) {
  const body = JSON.stringify(value)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
  })
  res.end(body)
}
