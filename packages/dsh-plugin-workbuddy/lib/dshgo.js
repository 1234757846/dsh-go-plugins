// DSHGO host plugin for dsh-plugin-workbuddy.
//
// Unlike the standard DSH 0.3 adapter (`lib/index.js`), DSHGO runs DSH 0.2.x
// and draws its UI natively. This entry:
//   * starts the WorkBuddy reverse-proxy gateway on loopback,
//   * exposes browser / API-key sign-in for both builds in a native panel,
//   * writes the two provider routes and their model catalogs into the
//     profile's llm-pi-ai configuration (via lib/dshgo-config.js),
//   * feeds a status strip and the panel with live account/model state.
//
// No `@deepseek-ai/dsh-llm` import here: that service does not exist in DSHGO.

import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { createGateway } from './gateway.js'
import { createCatalog } from './catalog.js'
import { PROVIDERS, SITES, siteOf } from './sites.js'
import { browserSignIn, saveAccount, apiKeyAccount } from './auth.js'
import { defaultPaths, readAccount, stateFileFor } from './store.js'
import { readApplied, locateProfile, sync } from './dshgo-config.js'

const require = createRequire(import.meta.url)
const YAML = require('../vendor/yaml/index.js')

export const name = 'dsh-plugin-workbuddy'

const zh = (caps) => !String(caps?.locale ?? '').startsWith('en')
const DEFAULT_PORT = 7876
const PANEL_POLL_MS = 60000

function gatewayKey(env = process.env) {
  const fromEnv = String(env.WORKBUDDY_GATEWAY_KEY ?? env.WORKBUDDY_API_KEY ?? '').trim()
  if (fromEnv) return fromEnv
  // The profile resolves WORKBUDDY_API_KEY from the credentials file; read the
  // same value so the local gateway accepts llm-pi-ai's requests.
  try {
    const file = path.join(defaultPaths(env).authFile.replace(/auth\.json$/, ''), '..', '.credentials.yaml')
    const doc = YAML.parse(fs.readFileSync(file, 'utf8'))
    const ref = doc?.refs?.WORKBUDDY_API_KEY
    if (typeof ref === 'string' && ref.trim()) return ref.trim()
  } catch {}
  return ''
}

export function apply(ctx) {
  const env = process.env
  const paths = defaultPaths(env)
  const authFile = paths.authFile
  const stateFile = stateFileFor(authFile)
  const catalog = createCatalog({ authFile, env })
  const port = Number(env.WORKBUDDY_DIRECT_PORT) > 0 ? Number(env.WORKBUDDY_DIRECT_PORT) : DEFAULT_PORT
  const apiKey = gatewayKey(env)
  const gateway = createGateway({
    authFile,
    stateFile,
    catalog,
    env,
    apiKey,
    hideHarnessName: true,
    defaultProvider: 'workbuddy',
    timeoutMs: 1200000,
  })
  const baseURL = `http://127.0.0.1:${port}/v1`

  const state = {
    gateway: { ready: false, error: '' },
    accounts: {},
    loginUrls: {},
    loginTasks: {},
    models: {},
    applied: {},
    checkedAt: 0,
    syncResult: null,
    notice: '',
  }
  const panelEmitters = new Set()
  const stripEmitters = new Map()

  function accountOf(siteId) {
    const account = readAccount(authFile, siteId)
    if (!account) return { signed: false, text: zh({ locale: env.LANG }) ? '未登录' : 'not signed in' }
    const invalid = Boolean(account.invalid)
    return {
      signed: !invalid,
      text: invalid ? '登录已失效' : account.source === 'key' ? 'API Key' : (account.accountName || account.uid || '已登录'),
      source: account.source,
      uid: account.uid || '',
    }
  }

  function snapshot(caps) {
    const cn = zh(caps)
    const facts = []
    facts.push({ label: cn ? '网关' : 'Gateway', value: baseURL })
    facts.push({ label: cn ? '凭据文件' : 'Auth file', value: authFile })
    facts.push({ label: cn ? '已写入配置' : 'In profile', value: state.applied.__text ?? (cn ? '未同步' : 'not synced') })
    const items = []
    for (const provider of PROVIDERS) {
      const site = siteOf(provider)
      const account = state.accounts[provider] ?? accountOf(provider)
      const models = state.models[provider] ?? []
      items.push({
        title: site.displayName,
        subtitle: `${account.text} · ${models.length} ${cn ? '个模型' : 'models'}`,
        trailing: account.signed ? (cn ? '已登录' : 'signed') : (cn ? '未登录' : 'off'),
      })
    }
    return {
      online: state.gateway.ready,
      statusText: state.gateway.ready ? (cn ? '反代网关已启动' : 'gateway running') : (state.gateway.error || (cn ? '网关未启动' : 'gateway offline')),
      notice: state.notice,
      facts,
      items,
      loginCn: state.loginUrls.workbuddy || '',
      loginAi: state.loginUrls['workbuddy-ai'] || '',
      accountCn: state.accounts.workbuddy?.text ?? accountOf('workbuddy').text,
      accountAi: state.accounts['workbuddy-ai']?.text ?? accountOf('workbuddy-ai').text,
    }
  }

  function push() {
    for (const emit of panelEmitters) {
      try { emit(snapshot({ locale: env.LANG })) } catch {}
    }
    for (const [emit, line] of stripEmitters) {
      try { emit(line()) } catch {}
    }
  }

  async function refresh() {
    for (const provider of PROVIDERS) state.accounts[provider] = accountOf(provider)
    for (const provider of PROVIDERS) {
      try { state.models[provider] = await catalog.list(provider) } catch { state.models[provider] = [] }
    }
    const applied = readApplied(env)
    state.applied = applied.routes ?? {}
    state.applied.__text = PROVIDERS.map((p) => `${p}: ${(state.applied[p] ?? []).length}`).join(' / ')
    state.checkedAt = Date.now()
    push()
    return snapshot({ locale: env.LANG })
  }

  function beginLogin(site) {
    if (state.loginTasks[site.id]) return state.loginTasks[site.id].url
    let resolveUrl
    const url = new Promise((r) => { resolveUrl = r })
    const task = browserSignIn(site, {
      authFile,
      env,
      fetchImpl: fetch,
      onUrl: async (value) => {
        state.loginUrls[site.id] = value
        resolveUrl(value)
        push()
      },
    }).then((account) => {
      state.loginTasks[site.id] = null
      state.loginUrls[site.id] = ''
      state.notice = `${site.displayName}：${account.accountName || account.uid || (zh({ locale: env.LANG }) ? '登录成功' : 'signed in')}`
      void refresh()
      return { ok: true }
    }).catch((error) => {
      state.loginTasks[site.id] = null
      state.loginUrls[site.id] = ''
      state.notice = `${site.displayName}：${error?.message || error}`
      push()
      return { ok: false }
    })
    state.loginTasks[site.id] = { url, task }
    return url
  }

  function saveKey(site, event) {
    const raw = event?.value?.value ?? event?.value ?? ''
    const key = String(raw).trim()
    if (!key) return { toast: zh({ locale: event?.locale }) ? '请先填 API Key' : 'Enter an API key first' }
    const account = apiKeyAccount(site, key)
    saveAccount(authFile, site.id, account).then(() => {
      state.notice = `${site.displayName}：API Key 已保存`
      void refresh()
    }).catch((error) => {
      state.notice = `${site.displayName}：${error?.message || error}`
      push()
    })
    return { refresh: true, toast: zh({ locale: event?.locale }) ? 'API Key 已保存' : 'API key saved' }
  }

  ctx.effect(() => {
    const started = gateway.listen({ host: '127.0.0.1', port })
      .then((info) => {
        state.gateway.ready = true
        state.gateway.error = ''
        state.notice = `${zh({ locale: env.LANG }) ? '网关已启动' : 'gateway running'} ${info.url}`
        void refresh()
      })
      .catch((error) => {
        state.gateway.error = `${zh({ locale: env.LANG }) ? '网关启动失败' : 'gateway failed'}: ${error?.message || error}`
        push()
      })
    void started
    return () => {
      gateway.close().catch(() => {})
    }
  }, 'workbuddy: reverse proxy gateway')

  ctx.inject(['dshGo'], (ctx) => {
    const dshGo = ctx.dshGo
    dshGo.on('open', () => ({ open: 'panel:workbuddy' }))

    dshGo.strip('wb-direct', (_scope, emit, caps) => {
      const line = () => ({
        text: state.gateway.ready
          ? `${zh(caps) ? 'WorkBuddy 直连' : 'WorkBuddy direct'} · ${(state.accounts.workbuddy?.signed ? 'CN✓' : 'CN·')} ${(state.accounts['workbuddy-ai']?.signed ? 'AI✓' : 'AI·')}`
          : (zh(caps) ? 'WorkBuddy 网关未启动' : 'WorkBuddy gateway offline'),
        tone: state.gateway.ready ? 'good' : 'warn',
      })
      stripEmitters.set(emit, line)
      emit(line())
      if (state.checkedAt === 0) void refresh()
      const timer = setInterval(() => { void refresh(); emit(line()) }, PANEL_POLL_MS)
      return () => { stripEmitters.delete(emit); clearInterval(timer) }
    })

    dshGo.panel('workbuddy', {
      view: (_scope, caps) => {
        const cn = zh(caps)
        return {
          v: 1,
          type: 'stack',
          title: cn ? 'WorkBuddy 直连' : 'WorkBuddy direct',
          children: [
            { type: 'metric', label: cn ? '网关' : 'Gateway', value: { $: 'data.statusText' } },
            { type: 'callout', tone: 'info', text: { $: 'data.notice' } },
            { type: 'text', text: cn ? '账号' : 'Accounts', tone: 'muted' },
            { type: 'list', items: { $: 'data.items' } },
            { type: 'text', text: cn ? '国内版登录链接（点登录后在浏览器完成）' : 'China sign-in link', tone: 'muted' },
            { type: 'text', text: { $: 'data.loginCn' } },
            { type: 'text', text: cn ? '国际版登录链接' : 'International sign-in link', tone: 'muted' },
            { type: 'text', text: { $: 'data.loginAi' } },
            { type: 'keyValue', items: { $: 'data.facts' } },
            {
              type: 'actions',
              items: [
                { label: cn ? '登录国内版' : 'Sign in CN', action: 'login-cn', icon: 'cloud', style: 'primary' },
                { label: cn ? '登录国际版' : 'Sign in AI', action: 'login-ai', icon: 'globe', style: 'primary' },
                { label: cn ? '刷新状态' : 'Refresh', action: 'refresh', icon: 'refresh' },
                { label: cn ? '同步模型' : 'Sync models', action: 'sync', icon: 'download' },
              ],
            },
            { type: 'text', text: cn ? '也可在终端用 dsh-workbuddy login --site workbuddy|workbuddy-ai 登录。' : 'Or sign in from the terminal: dsh-workbuddy login --site ...', tone: 'muted' },
          ],
        }
      },
      data: (_scope, emit, caps) => {
        panelEmitters.add(emit)
        emit(snapshot(caps))
        if (state.checkedAt === 0) void refresh()
        const timer = setInterval(() => { void refresh() }, PANEL_POLL_MS)
        return () => { panelEmitters.delete(emit); clearInterval(timer) }
      },
      actions: {
        'login-cn': () => ({
          pending: { label: zh({ locale: env.LANG }) ? '正在申请登录链接' : 'Getting sign-in link', timeoutMs: 30000 },
          result: async () => {
            const url = await beginLogin(SITES.workbuddy)
            return { link: url, toast: zh({ locale: env.LANG }) ? '在浏览器完成登录，回来点刷新' : 'Finish in the browser, then refresh' }
          },
        }),
        'login-ai': () => ({
          pending: { label: zh({ locale: env.LANG }) ? '正在申请登录链接' : 'Getting sign-in link', timeoutMs: 30000 },
          result: async () => {
            const url = await beginLogin(SITES['workbuddy-ai'])
            return { link: url, toast: zh({ locale: env.LANG }) ? '在浏览器完成登录，回来点刷新' : 'Finish in the browser, then refresh' }
          },
        }),
        refresh: () => ({
          pending: { label: zh({ locale: env.LANG }) ? '正在刷新' : 'Refreshing', timeoutMs: 20000 },
          result: async () => {
            await refresh()
            return { toast: zh({ locale: env.LANG }) ? '状态已刷新' : 'Status refreshed' }
          },
        }),
        sync: () => ({
          pending: { label: zh({ locale: env.LANG }) ? '正在写入模型' : 'Writing models', timeoutMs: 60000 },
          result: async () => {
            await refresh()
            const outcome = sync(state.models, baseURL, env)
            state.syncResult = outcome
            await refresh()
            return {
              toast: zh({ locale: env.LANG })
                ? `已同步 ${outcome.total} 个模型到 ${outcome.profile}，重启引擎后生效`
                : `Synced ${outcome.total} models to ${outcome.profile}; restart the engine`,
            }
          },
        }),
      },
    })
  })

  ctx.effect(() => () => {
    panelEmitters.clear()
    stripEmitters.clear()
  }, 'workbuddy: DSHGO panel emitters')
}

/** Resolve the auth file path (exported for tests). */
export function authFileLocation(env = process.env) {
  return defaultPaths(env).authFile
}

export { gatewayKey, locateProfile }
