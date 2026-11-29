// 把 DSH 的 workbuddy provider 从控制台（7863）切到插件网关（7876）。
// 只改 baseURL，模型 id 不变；写前备份，值已一致时不写。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { WORKBUDDY_BASE_URL } from './server.js'

const require = createRequire(import.meta.url)
let YAML
function yaml() {
  YAML ??= require('../vendor/yaml/index.js')
  return YAML
}

const HOME = process.env.DSH_HOME?.trim() || path.join(os.homedir(), '.dsh')

function locateProfile() {
  const profiles = path.join(HOME, 'profiles')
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
    if (fs.existsSync(file)) return file
  }
  return path.join(profiles, names[0] ?? 'web', 'cordis.patch.yml')
}

/**
 * 把 llm-pi-ai 里 workbuddy provider 的 baseURL 指到插件网关。
 * @returns {{ ok: boolean, changed: boolean, reason?: string }}
 */
export function switchProviderToKit() {
  const file = locateProfile()
  let text
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch {
    return { ok: false, changed: false, reason: 'no-profile' }
  }
  let document
  try {
    document = yaml().parseDocument(text, { keepSourceTokens: false })
  } catch {
    return { ok: false, changed: false, reason: 'unreadable-profile' }
  }
  const items = Array.isArray(document.contents?.items) ? document.contents.items : []
  let index = -1
  for (let i = 0; i < items.length; i += 1) {
    const id = items[i]?.get?.('id')
    const name = items[i]?.get?.('name')
    if (id === 'llm-pi-ai' || name === '@deepseek-ai/dsh-llm-pi-ai') {
      index = i
      break
    }
  }
  if (index < 0) return { ok: false, changed: false, reason: 'no-llm-entry' }
  const current = document.getIn([index, 'config', 'providers', 'workbuddy', 'baseURL'])
  if (current === WORKBUDDY_BASE_URL) return { ok: true, changed: false }
  if (current === undefined) return { ok: false, changed: false, reason: 'no-workbuddy-provider' }
  document.setIn([index, 'config', 'providers', 'workbuddy', 'baseURL'], WORKBUDDY_BASE_URL)
  try {
    fs.copyFileSync(file, `${file}.bak-kit-gateway`)
    fs.writeFileSync(file, document.toString(), 'utf8')
  } catch {
    return { ok: false, changed: false, reason: 'write-failed' }
  }
  return { ok: true, changed: true }
}
