// Account pool: reads WorkBuddy's own pool through its panel API, and holds a
// round-robin cursor. WorkBuddy already chooses an account for each request;
// this cursor only decides which account we *ask it to prefer* (by pausing the
// others) when a request has to be retried.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { config, upstreamKey } from './config.js'

const HOME = process.env.DSH_HOME?.trim() || path.join(os.homedir(), '.dsh')

const STATE_FILE = path.join(HOME, 'dsh-go', 'wb-aggregate', 'state.json')

let cache = { at: 0, accounts: [] }

/** Live account list: uid, nickname, credits, cooling/disabled/paused flags. */
export async function accounts(force = false) {
  if (!force && Date.now() - cache.at < 3000) return cache.accounts
  const key = upstreamKey()
  if (key === '') return cache.accounts
  try {
    const response = await fetch(`${config().panel}/overview`, {
      headers: { Authorization: `Bearer ${key}` },
      signal: AbortSignal.timeout(8000),
    })
    if (!response.ok) return cache.accounts
    const body = await response.json()
    const list = Array.isArray(body?.accounts) ? body.accounts : []
    cache = {
      at: Date.now(),
      accounts: list.map((entry) => ({
        uid: String(entry.uid ?? ''),
        nickname: String(entry.nickname ?? ''),
        credits: typeof entry.credits === 'number' ? entry.credits : undefined,
        creditsTotal: typeof entry.credits_total === 'number' ? entry.credits_total : undefined,
        cooling: entry.cooling === true,
        disabled: entry.disabled === true,
        paused: entry.paused === true,
        successCount: typeof entry.success_count === 'number' ? entry.success_count : 0,
        lastErr: typeof entry.last_err === 'string' ? entry.last_err : '',
      })).filter((entry) => entry.uid !== ''),
    }
  } catch {}
  return cache.accounts
}

/** Usage totals and recent requests, straight from WorkBuddy's own metrics. */
export async function usage() {
  const key = upstreamKey()
  const out = { totals: {}, metrics: {}, realm: [] }
  if (key === '') return out
  try {
    const [u, m] = await Promise.all([
      fetch(`${config().panel}/usage`, { headers: { Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(8000) }),
      fetch(`${config().panel}/request_metrics`, { headers: { Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(8000) }),
    ])
    if (u.ok) {
      const body = await u.json()
      out.totals = body?.totals ?? {}
      out.realm = Array.isArray(body?.by_realm) ? body.by_realm : []
    }
    if (m.ok) {
      const body = await m.json()
      out.metrics = {
        succeeded: body?.succeeded ?? 0,
        failed: body?.failed ?? 0,
        successRate: body?.success_rate ?? 0,
        avgLatencyMs: body?.avg_duration_ms ?? 0,
      }
    }
  } catch {}
  return out
}

/** Model catalog with display metadata, from the panel. */
export async function models() {
  const key = upstreamKey()
  if (key === '') return []
  try {
    const response = await fetch(`${config().panel}/models`, {
      headers: { Authorization: `Bearer ${key}` },
      signal: AbortSignal.timeout(8000),
    })
    if (!response.ok) return []
    const body = await response.json()
    return Array.isArray(body?.models) ? body.models : []
  } catch {
    return []
  }
}

/** Pause/pick: ask WorkBuddy to stop using every account except `uid`. */
export async function prefer(uid) {
  const list = await accounts(true)
  if (list.length < 2) return false
  const key = upstreamKey()
  if (key === '') return false
  const results = await Promise.all(list.map(async (entry) => {
    const action = entry.uid === uid ? 'resume' : 'pause'
    if (entry.disabled === true) return false
    try {
      const response = await fetch(`${config().panel}/accounts/${encodeURIComponent(entry.uid)}/${action}`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${key}` },
        signal: AbortSignal.timeout(8000),
      })
      return response.ok
    } catch {
      return false
    }
  }))
  return results.some(Boolean)
}

/** Undo a prefer(): resume every account that was usable before. */
export async function resumeAll() {
  const list = await accounts(true)
  const key = upstreamKey()
  if (key === '') return false
  await Promise.all(list.map(async (entry) => {
    if (entry.disabled === true) return
    try {
      await fetch(`${config().panel}/accounts/${encodeURIComponent(entry.uid)}/resume`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${key}` },
        signal: AbortSignal.timeout(8000),
      })
    } catch {}
  }))
  return true
}
