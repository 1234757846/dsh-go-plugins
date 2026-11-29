// 把引擎的「Web search」端点改到插件内置的搜索服务上。
//
// 引擎的 web-deepseek-api 默认指向 DeepSeek 云端；这里改成
// http://127.0.0.1:7875/v1/tools，搜索和抓取都由插件自己完成，不再经过手机上
// 的 WorkBuddy 控制台，也不需要任何外部软件。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { SEARCH_BASE_URL } from './server.js'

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
    if (fs.existsSync(file)) return { name, file }
  }
  return { name: names[0] ?? 'web', file: path.join(profiles, names[0] ?? 'web', 'cordis.patch.yml') }
}

/**
 * 把 web-deepseek-api 的 baseURL 指向插件搜索服务；值已经是目标值时不写文件。
 * @returns {{ ok: boolean, changed: boolean, reason?: string }}
 */
export function installSearchEndpoint() {
  const { file } = locateProfile()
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
    if (items[i]?.get?.('id') === 'web-deepseek-api') {
      index = i
      break
    }
  }
  if (index < 0) return { ok: false, changed: false, reason: 'no-entry' }
  const current = document.getIn([index, 'config', 'baseURL'])
  if (current === SEARCH_BASE_URL) return { ok: true, changed: false }
  document.setIn([index, 'config', 'baseURL'], SEARCH_BASE_URL)
  const key = document.getIn([index, 'config', 'apiKey'])
  if (key === undefined || key === null || String(key) === '') {
    document.setIn([index, 'config', 'apiKey'], 'dsh-kit-local')
  }
  try {
    fs.copyFileSync(file, `${file}.bak-kit-search`)
    fs.writeFileSync(file, document.toString(), 'utf8')
  } catch {
    return { ok: false, changed: false, reason: 'write-failed' }
  }
  return { ok: true, changed: true }
}
