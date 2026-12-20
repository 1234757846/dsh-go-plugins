#!/usr/bin/env node
// dsh-workbuddy — command-line companion for dsh-plugin-workbuddy.
//
//   dsh-workbuddy login   [--site workbuddy|workbuddy-ai|all] [--api-key [key]] [--no-open]
//   dsh-workbuddy status  [--site ...] [--json]
//   dsh-workbuddy logout  [--site ...|all]
//   dsh-workbuddy models  [--site ...] [--refresh] [--json]
//   dsh-workbuddy serve   [--port 8787] [--host 127.0.0.1] [--api-key <key>]
//
// Global flags: --auth-file <path> (default $DSH_HOME/workbuddy/auth.json or
// $DSH_WORKBUDDY_AUTH), --json, --help, --version.

import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline/promises'
import { readFileSync } from 'node:fs'
import { stdin as input, stdout as output } from 'node:process'
import { PROVIDERS, siteOf } from './sites.js'
import { defaultPaths, expandHome, readAccount, stateFileFor, readStore } from './store.js'
import {
  accessExpired, apiKeyAccount, browserSignIn, keyReadsConfig, needsRefresh,
  refreshAccount, removeAccount, saveAccount, SIGN_IN,
} from './auth.js'
import { fetchConfigModels, createCatalog } from './catalog.js'
import { WorkBuddyError } from './errors.js'
import { createGateway } from './gateway.js'

const SHORT = { h: 'help', v: 'version', j: 'json', s: 'site', p: 'port', k: 'api-key' }
const BOOLS = new Set(['help', 'version', 'json', 'refresh', 'no-open', 'no-verify'])
const OPTIONAL_VALUE = new Set(['api-key'])

const VERSION = (() => {
  try {
    return JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version || '0.0.0'
  } catch {
    return '0.0.0'
  }
})()

function parseArgs(argv) {
  const flags = {}
  const positional = []
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--') {
      positional.push(...argv.slice(i + 1))
      break
    }
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=')
      let key
      let value
      if (eq !== -1) {
        key = arg.slice(2, eq)
        value = arg.slice(eq + 1)
      } else {
        key = arg.slice(2)
        if (BOOLS.has(key)) {
          value = true
        } else if (OPTIONAL_VALUE.has(key)) {
          const next = argv[i + 1]
          if (next !== undefined && !next.startsWith('-')) {
            value = next
            i++
          } else {
            value = true
          }
        } else {
          const next = argv[i + 1]
          if (next !== undefined && !next.startsWith('-')) {
            value = next
            i++
          } else {
            value = true
          }
        }
      }
      flags[key] = value
      continue
    }
    if (arg.startsWith('-') && arg.length > 1 && !/^-\d/.test(arg)) {
      const short = arg.slice(1)
      const key = SHORT[short] ?? short
      if (BOOLS.has(key)) {
        flags[key] = true
      } else if (OPTIONAL_VALUE.has(key)) {
        const next = argv[i + 1]
        if (next !== undefined && !next.startsWith('-')) {
          flags[key] = next
          i++
        } else {
          flags[key] = true
        }
      } else {
        const next = argv[i + 1]
        if (next !== undefined && !next.startsWith('-')) {
          flags[key] = next
          i++
        } else {
          flags[key] = true
        }
      }
      continue
    }
    positional.push(arg)
  }
  return { command: positional[0] ?? '', rest: positional.slice(1), flags }
}

function authFileOf(flags) {
  const value = typeof flags['auth-file'] === 'string' ? flags['auth-file'].trim() : ''
  if (value) return expandHome(value)
  return defaultPaths(process.env).authFile
}

/** Resolve `--site`: undefined means "not given"; 'all' returns every site. */
function sitesOf(flags, fallback) {
  const raw = typeof flags.site === 'string' ? flags.site.trim() : ''
  if (!raw) {
    if (fallback === 'all') return PROVIDERS.map((id) => siteOf(id))
    return [siteOf(fallback ?? 'workbuddy')]
  }
  if (raw === 'all') return PROVIDERS.map((id) => siteOf(id))
  const site = siteOf(raw)
  if (!site) throw new Error(`未知的 --site 值：${raw}（可选：${PROVIDERS.join('、')}、all）`)
  return [site]
}

function relative(ms) {
  if (!Number.isFinite(ms)) return '未知'
  const abs = Math.abs(ms)
  const units = [['天', 86400000], ['小时', 3600000], ['分钟', 60000], ['秒', 1000]]
  for (const [name, size] of units) {
    if (abs >= size) return `${Math.round(abs / size)} ${name}`
  }
  return `${Math.round(abs)} 毫秒`
}

function whenText(timestamp) {
  if (!Number.isFinite(timestamp) || timestamp <= 0) return '未知'
  const delta = timestamp - Date.now()
  const date = new Date(timestamp).toLocaleString('zh-CN', { hour12: false })
  return delta >= 0 ? `${date}（还剩 ${relative(delta)}）` : `${date}（已过期 ${relative(delta)}）`
}

function maskKey(key) {
  const text = String(key ?? '')
  if (text.length <= 10) return '••••'
  return `${text.slice(0, 6)}…${text.slice(-4)}`
}

let openedNotice = false
function openBrowser(url, site) {
  const platform = process.platform
  let cmd
  let args
  if (platform === 'darwin') {
    cmd = 'open'
    args = [url]
  } else if (platform === 'win32') {
    cmd = 'cmd'
    args = ['/c', 'start', '', url]
  } else {
    cmd = 'xdg-open'
    args = [url]
  }
  try {
    const child = spawn(cmd, args, { stdio: 'ignore', detached: true })
    child.on('error', () => {
      if (!openedNotice) {
        openedNotice = true
        console.log(`（无法自动打开浏览器，请手动复制上面的链接到浏览器打开）`)
      }
    })
    child.unref()
    return true
  } catch {
    return false
  }
}

async function ask(question) {
  const rl = createInterface({ input, output })
  try {
    return await rl.question(question)
  } finally {
    rl.close()
  }
}

async function readKeyFromInput(flags, site) {
  if (typeof flags['api-key'] === 'string' && flags['api-key'].trim()) return flags['api-key'].trim()
  const envName = site.id === 'workbuddy-ai' ? 'WORKBUDDY_AI_API_KEY' : 'WORKBUDDY_API_KEY'
  const fromEnv = typeof process.env[envName] === 'string' ? process.env[envName].trim() : ''
  if (fromEnv) return fromEnv
  if (!input.isTTY) {
    const chunks = []
    for await (const chunk of input) chunks.push(chunk)
    const text = Buffer.concat(chunks).toString('utf8').trim()
    if (text) return text
    throw new Error(`没有提供 API Key：请传入 --api-key <key>，或设置环境变量 ${envName}`)
  }
  const typed = (await ask(`请粘贴 ${site.displayName} 的 API Key（可在 ${site.keysPage} 获取）：\n> `)).trim()
  if (!typed) throw new Error('API Key 不能为空')
  return typed
}

async function loginWithKey(site, flags, authFile) {
  const key = await readKeyFromInput(flags, site)
  if (/\s/.test(key)) throw new Error('API Key 中不应包含空白字符；请检查是否复制完整')
  const account = apiKeyAccount(site, key)
  let verified = false
  let modelCount = 0
  if (!flags['no-verify'] && keyReadsConfig(account)) {
    try {
      const models = await fetchConfigModels(site, account, { env: process.env })
      verified = true
      modelCount = models.length
    } catch (error) {
      if (error instanceof WorkBuddyError && error.status >= 400 && error.status < 500) {
        throw new WorkBuddyError(`WorkBuddy 拒绝了这个 API Key：${error.msg || error.message}`, {
          code: error.code, status: error.status, msg: error.msg, requestId: error.requestId, cause: error,
        })
      }
      console.log(`提示：暂时无法联网校验 API Key（${error?.message || error}），已按原样保存。`)
    }
  } else if (!flags['no-verify']) {
    console.log('提示：这种 API Key 无法读取模型目录，跳过在线校验。')
  }
  await saveAccount(authFile, site.id, account)
  if (flags.json) {
    console.log(JSON.stringify({ site: site.id, source: 'key', account }, null, 2))
  } else {
    console.log(`✓ 已为 ${site.displayName} 保存 API Key 登录（${maskKey(key)}）`)
    if (verified) console.log(`  模型目录校验通过，共 ${modelCount} 个模型`)
  }
}

async function loginWithBrowser(site, flags, authFile) {
  console.log(`正在向 ${site.displayName} 申请登录链接…`)
  const account = await browserSignIn(site, {
    authFile,
    timeoutMs: Number(flags.timeout) > 0 ? Number(flags.timeout) : SIGN_IN.totalMs,
    pollMs: Number(flags['poll-ms']) > 0 ? Number(flags['poll-ms']) : SIGN_IN.pollMs,
    onUrl: async (url) => {
      console.log('')
      console.log('请在浏览器中打开以下链接完成登录（用你要接入的 WorkBuddy 账号）：')
      console.log('')
      console.log(`  ${url}`)
      console.log('')
      if (!flags['no-open'] && output.isTTY) {
        if (openBrowser(url, site)) console.log('已尝试在默认浏览器中打开；若没有弹出，请手动复制上面的链接。')
      }
      console.log('等待 WorkBuddy 确认登录…（最长 5 分钟，Ctrl+C 取消）')
    },
  })
  if (flags.json) {
    console.log(JSON.stringify({ site: site.id, source: 'browser', account }, null, 2))
  } else {
    console.log('')
    console.log(`✓ 已登录 ${site.displayName}${account.accountName ? `：${account.accountName}` : ''}`)
    if (account.uid) console.log(`  用户 ID：${account.uid}`)
    if (account.enterpriseId) console.log(`  企业 ID：${account.enterpriseId}${account.enterpriseName ? `（${account.enterpriseName}）` : ''}`)
    console.log(`  登录凭据保存在：${authFile}`)
  }
}

async function cmdLogin(flags, rest) {
  const authFile = authFileOf(flags)
  const sites = sitesOf(flags, 'workbuddy')
  const useKey = flags['api-key'] !== undefined || rest.includes('--api-key')
  for (const site of sites) {
    if (useKey) await loginWithKey(site, flags, authFile)
    else await loginWithBrowser(site, flags, authFile)
  }
  if (sites.length > 0) {
    if (!flags.json) console.log('')
    if (!flags.json) console.log('下一步：在 DSH 中把模型提供方设为 workbuddy（国内版）或 workbuddy-ai（国际版）即可使用。')
  }
}

async function cmdStatus(flags) {
  const authFile = authFileOf(flags)
  const sites = sitesOf(flags, 'all')
  const out = []
  for (const site of sites) {
    const account = readAccount(authFile, site.id)
    if (!account) {
      out.push({ site: site.id, displayName: site.displayName, signedIn: false })
      continue
    }
    const row = {
      site: site.id,
      displayName: site.displayName,
      signedIn: true,
      source: account.source,
      accountName: account.accountName || '',
      uid: account.uid || '',
      enterpriseId: account.enterpriseId || '',
      enterpriseName: account.enterpriseName || '',
      invalid: account.invalid || null,
    }
    if (account.source === 'key') row.apiKey = maskKey(account.apiKey)
    else {
      row.accessExpiresAt = account.expiresAt || 0
      row.refreshExpiresAt = account.refreshExpiresAt || 0
      row.expired = accessExpired(account)
      row.needsRefresh = needsRefresh(account)
      row.obtainedAt = account.obtainedAt || 0
      row.refreshedAt = account.refreshedAt || 0
    }
    out.push(row)
  }
  if (flags.json) {
    console.log(JSON.stringify({ authFile, sites: out }, null, 2))
    return 0
  }
  console.log(`登录凭据文件：${authFile}`)
  for (const row of out) {
    console.log('')
    console.log(`● ${row.displayName}（${row.site}）`)
    if (!row.signedIn) {
      console.log('  状态：未登录')
      console.log(`  登录：dsh-workbuddy login --site ${row.site}`)
      continue
    }
    if (row.source === 'key') {
      console.log(`  状态：API Key 登录（${row.apiKey}）`)
      console.log(`  用户 ID：${row.uid}`)
      if (row.invalid) console.log(`  失效原因：${row.invalid.reason}`)
      continue
    }
    console.log(`  账号：${row.accountName || row.uid || '（未知）'}`)
    if (row.uid) console.log(`  用户 ID：${row.uid}`)
    if (row.enterpriseId) console.log(`  企业：${row.enterpriseId}${row.enterpriseName ? `（${row.enterpriseName}）` : ''}`)
    if (row.invalid) {
      console.log(`  状态：登录已失效（${row.invalid.reason || 'refresh token revoked'}）`)
      console.log(`  请重新登录：dsh-workbuddy login --site ${row.site}`)
    } else {
      console.log(`  Access Token 到期：${whenText(row.accessExpiresAt)}`)
      console.log(`  Refresh Token 到期：${whenText(row.refreshExpiresAt)}`)
      if (row.expired) console.log('  状态：Access Token 已过期，下次请求会自动刷新')
      else if (row.needsRefresh) console.log('  状态：下次请求前会自动刷新')
      else console.log('  状态：正常')
    }
  }
  return 0
}

async function cmdLogout(flags) {
  const authFile = authFileOf(flags)
  const sites = sitesOf(flags, 'all')
  let removed = 0
  for (const site of sites) {
    const had = await removeAccount(authFile, site.id)
    if (had) removed++
    if (flags.json) continue
    console.log(had ? `✓ 已退出 ${site.displayName} 的登录` : `- ${site.displayName} 本来就没有登录`)
  }
  if (flags.json) console.log(JSON.stringify({ authFile, removed, sites: sites.map((s) => s.id) }, null, 2))
  return 0
}

async function cmdModels(flags) {
  const authFile = authFileOf(flags)
  const sites = sitesOf(flags, 'all')
  const catalog = createCatalog({ authFile, env: process.env })
  if (flags.refresh) catalog.invalidate()
  if (flags.json) {
    const data = {}
    for (const site of sites) data[site.id] = await catalog.list(site.id)
    console.log(JSON.stringify(data, null, 2))
    return 0
  }
  for (const site of sites) {
    const account = readAccount(authFile, site.id)
    const models = await catalog.list(site.id)
    console.log('')
    console.log(`● ${site.displayName}（${site.id}）— ${models.length} 个模型${account ? '' : '（未登录，显示内置列表）'}`)
    for (const model of models) {
      const detail = []
      if (Array.isArray(model.inputModalities) && model.inputModalities.includes('image')) detail.push('支持图片')
      console.log(`  ${model.id.padEnd(24)} ${model.name}${detail.length ? `  [${detail.join('、')}]` : ''}`)
    }
  }
  return 0
}

async function cmdServe(flags) {
  const authFile = authFileOf(flags)
  const port = Number(flags.port) > 0 ? Number(flags.port) : 8787
  const host = typeof flags.host === 'string' ? flags.host : '127.0.0.1'
  const apiKey = typeof flags['api-key'] === 'string' ? flags['api-key'] : ''
  const defaultProvider = PROVIDERS.includes(flags['default-provider']) ? flags['default-provider'] : 'workbuddy'
  const catalog = createCatalog({ authFile, env: process.env })
  const gateway = createGateway({
    authFile,
    stateFile: stateFileFor(authFile),
    catalog,
    env: process.env,
    hideHarnessName: flags['show-harness-name'] ? false : true,
    apiKey,
    defaultProvider,
  })
  const info = await gateway.listen({ host, port })
  console.log(`dsh-workbuddy OpenAI 兼容反代网关已启动`)
  console.log(`  Base URL : ${info.url}/v1`)
  console.log(`  模型列表 : GET  ${info.url}/v1/models`)
  console.log(`  对话接口 : POST ${info.url}/v1/chat/completions`)
  console.log(`  登录凭据 : ${authFile}`)
  console.log(`  默认路由 : ${defaultProvider}（可用模型前缀 workbuddy/ 或 workbuddy-ai/ 指定）`)
  if (apiKey) console.log('  鉴权     : 需要 Authorization: Bearer <你的网关 Key>')
  else console.log('  鉴权     : 未设置 --api-key，仅允许本机访问')
  console.log('按 Ctrl+C 停止。')
  await new Promise((resolve) => {
    const stop = () => {
      gateway.close().finally(resolve)
    }
    process.once('SIGINT', stop)
    process.once('SIGTERM', stop)
  })
  return 0
}

function usage() {
  return `dsh-workbuddy ${VERSION} — WorkBuddy（国内版 / 国际版）账号与反代工具

用法：
  dsh-workbuddy <命令> [选项]

命令：
  login     登录 WorkBuddy 账号（浏览器授权或 API Key）
              --site <workbuddy|workbuddy-ai|all>   要登录的站点（默认 workbuddy）
              --api-key [key]                       使用 API Key 登录；省略 key 时读取环境变量或提示输入
              --no-open                             不自动打开浏览器，只打印登录链接
              --no-verify                           保存 API Key 前不联网校验
  status    查看登录状态与 Token 到期时间        [--site ...] [--json]
  logout    退出登录并删除本地凭据                [--site ...|all]
  models    列出可用模型（已登录时读取账号的实时模型目录）[--site ...] [--refresh] [--json]
  serve     启动本地 OpenAI 兼容反代网关
              --host <地址>（默认 127.0.0.1）  --port <端口>（默认 8787）
              --api-key <key>                   要求客户端携带的 Bearer Key
              --default-provider <workbuddy|workbuddy-ai>  裸模型名走哪个站点（默认 workbuddy）

全局选项：
  --auth-file <路径>   指定登录凭据文件（默认 $DSH_HOME/workbuddy/auth.json，或 $DSH_WORKBUDDY_AUTH）
  --json               以 JSON 输出
  -h, --help           显示帮助
  -v, --version        显示版本

示例：
  dsh-workbuddy login --site workbuddy
  dsh-workbuddy login --site workbuddy-ai --no-open
  dsh-workbuddy login --site workbuddy --api-key ck_xxxxxxxx
  dsh-workbuddy status
  dsh-workbuddy models --site workbuddy-ai
  dsh-workbuddy serve --port 8787 --api-key local-secret

环境变量：
  DSH_HOME                    DSH 主目录（默认 ~/.dsh）
  DSH_WORKBUDDY_AUTH          登录凭据文件路径
  WORKBUDDY_API_KEY           国内版 API Key（--api-key 未给出时使用）
  WORKBUDDY_AI_API_KEY        国际版 API Key（--api-key 未给出时使用）
  WORKBUDDY_APP_VERSION / WORKBUDDY_CLI_VERSION      覆盖国内版客户端版本号（x.y.z）
  WORKBUDDY_AI_APP_VERSION / WORKBUDDY_AI_CLI_VERSION 覆盖国际版客户端版本号（x.y.z）

插件配置中也可开启内嵌网关（cordis 配置）：
  gateway:
    enabled: true
    host: 127.0.0.1
    port: 8787
    apiKey: ""
    defaultProvider: workbuddy
`
}

async function main(argv) {
  const { command, rest, flags } = parseArgs(argv)
  if (flags.version && !command) {
    console.log(VERSION)
    return 0
  }
  if (!command || command === 'help' || flags.help) {
    console.log(usage())
    return 0
  }
  if (command === 'version') {
    console.log(VERSION)
    return 0
  }
  try {
    if (command === 'login') return await cmdLogin(flags, rest)
    if (command === 'status') return await cmdStatus(flags)
    if (command === 'logout') return await cmdLogout(flags)
    if (command === 'models') return await cmdModels(flags)
    if (command === 'serve') return await cmdServe(flags)
    console.error(`未知命令：${command}\n`)
    console.error(usage())
    return 2
  } catch (error) {
    if (flags.json) {
      console.error(JSON.stringify({ error: { message: error?.message || String(error), code: error?.code, status: error?.status, signIn: error?.signIn } }, null, 2))
    } else {
      console.error(`错误：${error?.message || error}`)
      if (error?.hint) console.error(`提示：${error.hint}`)
    }
    return 1
  }
}

main(process.argv.slice(2)).then(
  (code) => {
    // `serve` resolves only after shutdown; other commands exit directly.
    if (code !== undefined) process.exitCode = code
  },
  (error) => {
    console.error(`错误：${error?.message || error}`)
    process.exitCode = 1
  },
)
