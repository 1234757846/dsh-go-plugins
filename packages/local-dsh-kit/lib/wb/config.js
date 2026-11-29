// Reads and rewrites this host's profile patch layer so the gateway's models
// show up as a DSH provider. The YAML document API keeps the rest of the file
// (comments, other entries) as it was.
import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { API_KEY_ENV, baseURL, dshHome } from './gateway.js'
import { nameCatalog, orderedModels } from './names.js'

const require = createRequire(import.meta.url)
let YAML
function yaml() {
  YAML ??= require('../vendor/yaml/index.js')
  return YAML
}

export const PROVIDER_ID = 'workbuddy'
const LLM_PLUGIN = {
  id: 'llm-pi-ai',
  name: '@deepseek-ai/dsh-llm-pi-ai',
}

/** The patch layer of the profile the engine runs. */
export function locateProfile() {
  const profiles = path.join(dshHome(), 'profiles')
  const names = []
  if (process.env.DSH_PROFILE) names.push(process.env.DSH_PROFILE)
  names.push('web')
  try {
    for (const entry of fs.readdirSync(profiles, { withFileTypes: true })) {
      if (entry.isDirectory() && !names.includes(entry.name)) names.push(entry.name)
    }
  } catch {}
  for (const name of names) {
    const file = path.join(profiles, name, 'cordis.patch.yml')
    if (fs.existsSync(file)) return { name, file }
  }
  return { name: names[0] ?? 'web', file: path.join(profiles, names[0] ?? 'web', 'cordis.patch.yml') }
}

function parse(text) {
  const document = yaml().parseDocument(text, { keepSourceTokens: false })
  if (document.errors?.length) throw new Error(document.errors[0].message)
  if (document.contents == null) document.contents = document.createNode([])
  if (!Array.isArray(document.contents.items)) throw new Error('patch layer is not a list')
  return document
}

/** Index of the llm-pi-ai patch entry, or -1. */
export function llmEntryIndex(document) {
  const items = document.contents.items
  for (let index = 0; index < items.length; index += 1) {
    const id = items[index]?.get?.('id')
    const name = items[index]?.get?.('name')
    if (id === LLM_PLUGIN.id || name === LLM_PLUGIN.name) return index
  }
  return -1
}

/** The provider the profile sends new chats to, when a session has no selection yet. */
export function defaultProvider() {
  try {
    const { file } = locateProfile()
    const document = parse(fs.readFileSync(file, 'utf8'))
    const items = document.contents.items
    for (let index = 0; index < items.length; index += 1) {
      if (items[index]?.get?.('id') !== 'agent-default-model') continue
      const provider = document.getIn([index, 'config', 'provider'])
      return typeof provider === 'string' ? provider : undefined
    }
  } catch {}
  return undefined
}

/** What the profile currently declares for the gateway provider. */
export function readApplied() {
  const { file, name } = locateProfile()
  let text
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch {
    return { profile: name, file, exists: false, modelIds: [], baseURL: '' }
  }
  let document
  try {
    document = parse(text)
  } catch {
    return { profile: name, file, exists: true, broken: true, modelIds: [], baseURL: '' }
  }
  const index = llmEntryIndex(document)
  if (index < 0) return { profile: name, file, exists: true, modelIds: [], baseURL: '' }
  const models = document.getIn([index, 'config', 'providers', PROVIDER_ID, 'models'])
  const url = document.getIn([index, 'config', 'providers', PROVIDER_ID, 'baseURL'])
  const modelIds = Array.isArray(models?.items)
    ? models.items.map((item) => item?.get?.('id')).filter((id) => typeof id === 'string')
    : []
  return {
    profile: name,
    file,
    exists: true,
    modelIds,
    baseURL: typeof url === 'string' ? url : '',
  }
}

/** Model entries in the shape llm-pi-ai validates. */
export function toConfigModels(models) {
  const ordered = orderedModels(models)
  const names = nameCatalog(ordered)
  return ordered.map((model) => {
    const entry = { id: model.id }
    const name = names.get(model.id) ?? ''
    if (name !== '' && name !== model.id) entry.name = name
    const window = Number.isInteger(model.contextWindow) && model.contextWindow > 0 ? model.contextWindow : 128000
    entry.contextWindow = window
    const max = Number.isInteger(model.maxTokens) && model.maxTokens > 0 ? model.maxTokens : 8192
    entry.maxTokens = Math.min(max, window)
    // Every capability on, for every model: the console's own catalog is
    // incomplete (some entries say nothing at all), so the picker offers
    // vision and every thinking level everywhere.
    entry.input = ['text', 'image']
    entry.reasoningEfforts = {
      off: null,
      low: 'low',
      medium: 'medium',
      high: 'high',
      xhigh: 'xhigh',
      max: 'max',
    }
    return entry
  })
}

/**
 * Write the gateway provider (and its model catalog) into the profile patch.
 * @returns {{added: string[], removed: string[], total: number, backup: string, profile: string}}
 */
export function sync(models) {
  const { file, name } = locateProfile()
  let text = ''
  let existed = false
  try {
    text = fs.readFileSync(file, 'utf8')
    existed = true
  } catch {}
  const document = existed && text.trim() !== '' ? parse(text) : parse('[]\n')
  let index = llmEntryIndex(document)
  if (index < 0) {
    const entry = document.createNode({ id: LLM_PLUGIN.id, name: LLM_PLUGIN.name, config: {} })
    document.contents.items.push(entry)
    index = document.contents.items.length - 1
  }
  const before = document.getIn([index, 'config', 'providers', PROVIDER_ID, 'models'])
  const previousIds = Array.isArray(before?.items)
    ? before.items.map((item) => item?.get?.('id')).filter((id) => typeof id === 'string')
    : []

  const route = [
    index,
    'config',
    'providers',
    PROVIDER_ID,
  ]
  document.setIn([...route, 'displayName'], document.createNode('WorkBuddy'))
  document.setIn([...route, 'api'], document.createNode('openai-completions'))
  document.setIn([...route, 'baseURL'], document.createNode(baseURL()))
  document.setIn([...route, 'apiKeyEnv'], document.createNode(API_KEY_ENV))
  document.setIn([...route, 'models'], document.createNode(toConfigModels(models)))

  const next = document.toString({ lineWidth: 0 })
  const backup = `${file}.bak`
  try {
    fs.copyFileSync(file, backup)
  } catch {}
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(tmp, next, 'utf8')
  fs.renameSync(tmp, file)

  const ids = models.map((model) => model.id)
  return {
    added: ids.filter((id) => !previousIds.includes(id)),
    removed: previousIds.filter((id) => !ids.includes(id)),
    total: ids.length,
    backup,
    profile: name,
  }
}
