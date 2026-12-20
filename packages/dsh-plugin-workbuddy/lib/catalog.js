// WorkBuddy model catalogs: live `/v3/config` for signed-in accounts with the
// built-in list as fallback, cached per site and invalidated by auth changes.

import { statSync } from 'node:fs'
import { siteOf, PROVIDERS, clientVersions } from './sites.js'
import { wbCall, accountHeaders } from './client.js'
import { ensureAccess, keyReadsConfig } from './auth.js'
import { readAccount } from './store.js'

/** Reasoning levels a model may list, from least to most effort. */
const EFFORT_ORDER = ['low', 'medium', 'high', 'xhigh', 'max']
/** Models that accept `reasoning_effort: "none"` though /v3/config calls them reasoning-only. */
const OFF_TAKEN = new Set(['deepseek-v4.1-flash', 'deepseek-v4.1-flash-sg'])

const EFFORT_NAMES = {
  none: 'Off',
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'Extra high',
  max: 'Max',
}

/** Display name for one reasoning-effort id. */
export function effortName(id) {
  return EFFORT_NAMES[id] ?? id
}

function normalizeEntry(def, site) {
  const efforts = Array.isArray(def.efforts) ? def.efforts.filter((e) => typeof e === 'string' && e) : []
  const images = def.images !== undefined ? def.images === true : !site.noImages.includes(def.id)
  const entry = {
    id: def.id,
    name: def.name || def.id,
    contextWindow: Number.isInteger(def.contextWindow) && def.contextWindow > 0 ? def.contextWindow : undefined,
    maxOutputTokens: Number.isInteger(def.maxOutputTokens) && def.maxOutputTokens > 0 ? def.maxOutputTokens : undefined,
    images,
    efforts,
    defaultEffort: efforts.includes(def.defaultEffort) ? def.defaultEffort : undefined,
  }
  if (typeof def.description === 'string' && def.description) entry.description = def.description
  return entry
}

/** The built-in fallback catalog for one site. */
export function staticEntries(site) {
  return site.staticModels.map((def) => normalizeEntry(def, site))
}

function effortsOf(def, site, id) {
  const said = def.reasoning?.supportedEfforts
  let efforts
  if (Array.isArray(said) && said.length > 0) {
    efforts = said.filter((e) => typeof e === 'string' && e)
  } else if (def.supportsReasoning === true) {
    // Some models only say supportsReasoning + a default effort; they take
    // low, high and max plus their own default (measured by the magpie plugin).
    const own = def.reasoning?.effort
    const set = new Set(['low', 'high', 'max', ...(EFFORT_ORDER.includes(own) ? [own] : [])])
    efforts = EFFORT_ORDER.filter((e) => set.has(e))
  } else {
    return []
  }
  if (efforts.length === 0) return []
  const canOff = def.reasoning?.canDisableThinking
  const off = (!def.onlyReasoning && (canOff == null || canOff)) || OFF_TAKEN.has(id)
  return off ? ['none', ...efforts.filter((e) => e !== 'none')] : efforts
}

/**
 * Parse a `/v3/config` payload into normalized model entries, following the
 * CLI agent's own model list (and enterprise `custom:` models appended after).
 * @param {object} site
 * @param {object} cfg - `env.data` of GET /v3/config
 */
export function parseConfigModels(site, cfg) {
  const defs = Array.isArray(cfg?.models) ? cfg.models : []
  const byId = new Map()
  for (const d of defs) if (d && typeof d.id === 'string' && d.id) byId.set(d.id, d)
  const out = []
  const seen = new Set()
  const add = (id, d) => {
    if (typeof id !== 'string' || !id || seen.has(id)) return
    seen.add(id)
    const efforts = d ? effortsOf(d, site, id) : []
    const ownDefault = d?.reasoning?.defaultEffort ?? d?.reasoning?.effort
    const entry = normalizeEntry({
      id,
      name: typeof d?.name === 'string' && d.name ? d.name : id,
      contextWindow: Number(d?.maxInputTokens) > 0 ? Number(d.maxInputTokens) : undefined,
      maxOutputTokens: Number(d?.maxOutputTokens) > 0 ? Number(d.maxOutputTokens) : undefined,
      images: d ? d.supportsImages === true && !site.noImages.includes(id) : !site.noImages.includes(id),
      efforts,
      defaultEffort: typeof ownDefault === 'string' && efforts.includes(ownDefault) ? ownDefault : undefined,
    }, site)
    out.push(entry)
  }

  let cli = false
  for (const agent of Array.isArray(cfg?.agents) ? cfg.agents : []) {
    if (agent?.name !== 'cli') continue
    cli = true
    for (const id of Array.isArray(agent.models) ? agent.models : []) add(id, byId.get(id))
  }
  if (cli) {
    // An enterprise's own models ("custom:<name>|<name>") arrive in `models`
    // but not in the cli agent's list; WorkBuddy's CLI appends them itself.
    for (const d of defs) {
      if (typeof d?.id === 'string' && d.id.startsWith('custom:') && !seen.has(d.id)) add(d.id, d)
    }
  }

  // Models the config names alike (deepseek-v4.1-flash / deepseek-v4.1-flash-sg
  // are both "Deepseek-V4.1-Flash"): the shortest id keeps the bare name, the
  // others carry the rest of their id.
  const alike = new Map()
  for (const m of out) alike.set(m.name, [...(alike.get(m.name) ?? []), m])
  for (const [name, list] of alike) {
    if (list.length < 2) continue
    const base = list.find((b) => list.every((m) => m === b || m.id.startsWith(`${b.id}-`))) ?? list[0]
    for (const m of list) {
      if (m === base) continue
      const rest = m.id.startsWith(`${base.id}-`) ? m.id.slice(base.id.length + 1) : ''
      m.name = `${name} (${rest ? rest.toUpperCase() : m.id})`
    }
  }
  return out
}

/**
 * Read the account's live model catalog from `/v3/config` (plus an
 * enterprise's own models from the console list when one is named).
 */
export async function fetchConfigModels(site, account, options = {}) {
  const { fetchImpl = fetch, env = process.env, signal, timeoutMs = 15000 } = options
  const versions = clientVersions(site, env)
  const cfg = await wbCall(site, account, 'GET', '/v3/config', {
    headers: { ...accountHeaders(site, account, env), 'X-IDE-Version': versions.app, Accept: 'application/json' },
    fetchImpl,
    env,
    signal,
    timeoutMs,
  })
  const models = parseConfigModels(site, cfg)

  const enterpriseId = typeof account?.enterpriseId === 'string' ? account.enterpriseId.trim() : ''
  if (enterpriseId) {
    try {
      const list = await wbCall(site, account, 'GET', `/console/enterprises/${encodeURIComponent(enterpriseId)}/config/models`, {
        headers: { ...accountHeaders(site, account, env), Accept: 'application/json' },
        fetchImpl,
        env,
        signal,
        timeoutMs: Math.min(5000, timeoutMs),
      })
      const seen = new Set(models.map((m) => m.id))
      for (const d of Array.isArray(list) ? list : []) {
        if (typeof d?.id === 'string' && d.id.startsWith('custom:') && !seen.has(d.id)) {
          const efforts = effortsOf(d, site, d.id)
          models.push(normalizeEntry({
            id: d.id,
            name: d.name || d.id,
            contextWindow: Number(d.maxInputTokens) > 0 ? Number(d.maxInputTokens) : undefined,
            maxOutputTokens: Number(d.maxOutputTokens) > 0 ? Number(d.maxOutputTokens) : undefined,
            images: d.supportsImages === true,
            efforts,
            defaultEffort: d.reasoning?.defaultEffort ?? d.reasoning?.effort,
          }, site))
          seen.add(d.id)
        }
      }
    } catch {
      // the plan's models still stand
    }
  }
  return models
}

/**
 * Per-plugin catalog cache.
 * @param {{authFile: string, env?: object, ttlMs?: number, fetchImpl?: Fetch}} options
 */
export function createCatalog(options) {
  const { authFile, env = process.env, ttlMs = 300000, fetchImpl = fetch } = options
  /** @type {Map<string, {at: number, stamp: string, models: object[], live: boolean}>} */
  const cache = new Map()

  const stampOf = () => {
    try {
      const s = statSync(authFile)
      return `${s.mtimeMs}:${s.size}`
    } catch {
      return 'none'
    }
  }

  async function load(provider, { refresh = false, signal } = {}) {
    const site = siteOf(provider)
    if (!site) throw new Error(`unknown WorkBuddy provider: ${provider}`)
    const stamp = stampOf()
    const hit = cache.get(provider)
    if (!refresh && hit && hit.stamp === stamp && Date.now() - hit.at < ttlMs) return hit

    let models = null
    let live = false
    try {
      const account = readAccount(authFile, site.id)
      if (account && (!account.invalid || account.source === 'key') && keyReadsConfig(account)) {
        const auth = await ensureAccess(site, { authFile, env, fetchImpl, signal })
        if (keyReadsConfig(auth)) {
          models = await fetchConfigModels(site, auth, { env, fetchImpl, signal })
          live = true
        }
      }
    } catch {
      // not signed in, expired, or /v3/config unavailable: use the built-in list
    }
    const entry = { at: Date.now(), stamp, models: models ?? staticEntries(site), live }
    cache.set(provider, entry)
    return entry
  }

  return {
    /** DSH `LlmModelInfo[]` for one provider route. */
    async list(provider, opts) {
      const { models } = await load(provider, opts)
      return models.map((m) => ({
        provider,
        id: m.id,
        name: m.name,
        ...(m.description ? { description: m.description } : {}),
        inputModalities: m.images ? ['text', 'image'] : ['text'],
      }))
    },
    /** Normalized entry for one model id (falls back to built-in/generic metadata). */
    async entry(provider, modelId, opts) {
      const site = siteOf(provider)
      const { models } = await load(provider, opts)
      const found = models.find((m) => m.id === modelId)
      if (found) return found
      const fallback = staticEntries(site).find((m) => m.id === modelId)
      if (fallback) return fallback
      return { id: modelId, name: modelId, images: false, efforts: [], contextWindow: undefined, maxOutputTokens: undefined }
    },
    /** Drop cached catalogs (all routes, or one). */
    invalidate(provider) {
      if (provider) cache.delete(provider)
      else cache.clear()
    },
    /** Ensure the catalog for every signed-in site has been read once. */
    async warm(signal) {
      await Promise.allSettled(PROVIDERS.map((p) => load(p, { signal })))
    },
  }
}
