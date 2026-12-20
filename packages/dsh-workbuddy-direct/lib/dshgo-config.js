// DSHGO profile patch writer: point llm-pi-ai's `workbuddy` and
// `workbuddy-ai` routes at this plugin's local reverse-proxy gateway and
// publish the accounts' model catalogs into the profile.
//
// Uses the YAML document API so comments and unrelated providers in the
// profile's cordis.patch.yml are preserved. The vendor copy is yaml@2.9.1
// (ISC), the same one the other DSHGO plugins in this repo use.

import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { dshHome } from './store.js'
import { PROVIDERS } from './sites.js'

const require = createRequire(import.meta.url)
let YAML
function yaml() {
  YAML ??= require('../vendor/yaml/index.js')
  return YAML
}

export const LLM_PLUGIN = { id: 'llm-pi-ai', name: '@deepseek-ai/dsh-llm-pi-ai' }
export const API_KEY_ENV = 'WORKBUDDY_API_KEY'

/** The profile patch layer the engine runs. */
export function locateProfile(env = process.env) {
  const profiles = path.join(dshHome(env), 'profiles')
  const names = []
  if (typeof env.DSH_PROFILE === 'string' && env.DSH_PROFILE.trim()) names.push(env.DSH_PROFILE.trim())
  names.push('web')
  try {
    for (const entry of fs.readdirSync(profiles, { withFileTypes: true })) {
      if (entry.isDirectory() && !names.includes(entry.name)) names.push(entry.name)
    }
  } catch {}
  const name = names[0] ?? 'web'
  return { name, file: path.join(profiles, name, 'cordis.patch.yml') }
}

export function parse(text) {
  const document = yaml().parseDocument(text, { keepSourceTokens: false })
  if (document.errors?.length) throw new Error(document.errors[0].message)
  if (document.contents == null) document.contents = document.createNode([])
  if (!Array.isArray(document.contents.items)) throw new Error('patch layer is not a list')
  return document
}

export function llmEntryIndex(document) {
  const items = document.contents.items
  for (let i = 0; i < items.length; i++) {
    const id = items[i]?.get?.('id')
    const name = items[i]?.get?.('name')
    if (id === LLM_PLUGIN.id || name === LLM_PLUGIN.name) return i
  }
  return -1
}

/** What the profile currently declares for the gateway routes. */
export function readApplied(env = process.env) {
  const { file, name } = locateProfile(env)
  let text
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch {
    return { profile: name, file, exists: false, routes: {}, baseURL: '' }
  }
  let document
  try {
    document = parse(text)
  } catch {
    return { profile: name, file, exists: true, broken: true, routes: {}, baseURL: '' }
  }
  const index = llmEntryIndex(document)
  if (index < 0) return { profile: name, file, exists: true, routes: {}, baseURL: '' }
  const routes = {}
  for (const provider of PROVIDERS) {
    const models = document.getIn([index, 'config', 'providers', provider, 'models'])
    const ids = Array.isArray(models?.items)
      ? models.items.map((item) => item?.get?.('id')).filter((id) => typeof id === 'string')
      : []
    routes[provider] = ids
  }
  const url = document.getIn([index, 'config', 'providers', 'workbuddy', 'baseURL'])
  return { profile: name, file, exists: true, routes, baseURL: typeof url === 'string' ? url : '' }
}

const EFFORT_KEYS = {
  none: 'off',
  off: 'off',
  low: 'low',
  medium: 'medium',
  high: 'high',
  xhigh: 'xhigh',
  max: 'max',
}

/** One model entry in the shape llm-pi-ai validates. */
export function toConfigModel(provider, model) {
  const entry = {
    // The international route needs an explicit prefix so the gateway picks
    // that site even though llm-pi-ai sends a bare model id per provider.
    id: provider === 'workbuddy-ai' ? `workbuddy-ai/${model.id}` : model.id,
    name: model.name || model.id,
  }
  const window = Number.isInteger(model.contextWindow) && model.contextWindow > 0 ? model.contextWindow : 128000
  const max = Number.isInteger(model.maxOutputTokens) && model.maxOutputTokens > 0 ? model.maxOutputTokens : 8192
  entry.contextWindow = window
  entry.maxTokens = Math.min(max, window)
  entry.input = model.images === false ? ['text'] : ['text', 'image']
  const efforts = {}
  for (const effort of Array.isArray(model.efforts) ? model.efforts : []) {
    const key = EFFORT_KEYS[effort]
    if (key) efforts[key] = key === 'off' ? null : effort
  }
  if (Object.keys(efforts).length > 0) entry.reasoningEfforts = efforts
  return entry
}

/**
 * Write both gateway routes into the profile patch.
 * @param {{models: Record<string, object[]>}} catalogs
 * @param {string} baseURL - gateway base URL, e.g. http://127.0.0.1:7876/v1
 * @returns {{added: string[], removed: string[], total: number, backup: string, profile: string}}
 */
export function sync(catalogs, baseURL, env = process.env) {
  const { file, name } = locateProfile(env)
  let text = ''
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch {}
  const document = text.trim() !== '' ? parse(text) : parse('[]\n')
  let index = llmEntryIndex(document)
  if (index < 0) {
    document.contents.items.push(document.createNode({ id: LLM_PLUGIN.id, name: LLM_PLUGIN.name, config: {} }))
    index = document.contents.items.length - 1
  }

  const before = readApplied(env)
  const previous = PROVIDERS.flatMap((p) => before.routes[p] ?? [])
  const all = []
  for (const provider of PROVIDERS) {
    const models = Array.isArray(catalogs?.[provider]) ? catalogs[provider] : []
    const entries = models.map((m) => toConfigModel(provider, m))
    all.push(...entries.map((m) => m.id))
    const route = [index, 'config', 'providers', provider]
    document.setIn([...route, 'displayName'], document.createNode(provider === 'workbuddy-ai' ? 'WorkBuddy AI（国际版）' : 'WorkBuddy（国内版）'))
    document.setIn([...route, 'api'], document.createNode('openai-completions'))
    document.setIn([...route, 'baseURL'], document.createNode(baseURL))
    document.setIn([...route, 'apiKeyEnv'], document.createNode(API_KEY_ENV))
    document.setIn([...route, 'models'], document.createNode(entries))
  }

  const next = document.toString({ lineWidth: 0 })
  const backup = `${file}.bak`
  try {
    fs.copyFileSync(file, backup)
  } catch {}
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(tmp, next, 'utf8')
  fs.renameSync(tmp, file)

  return {
    added: all.filter((id) => !previous.includes(id)),
    removed: previous.filter((id) => !all.includes(id)),
    total: all.length,
    backup,
    profile: name,
  }
}
