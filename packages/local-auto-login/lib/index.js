// local-auto-login — 保存站点账号后一键自动填表登录，并把 cookie 留在本机。
//
// 密码不经过视图和对话：用户在终端跑一次 bin/add.mjs 输入密码，插件只读本机
// 600 权限的 credentials.json。登录用通用表单解析，适合 GitHub 这类服务端渲染
// 的登录页；遇到 2FA / 验证码会明确提示，不会假装成功。
import { fetchWithCookies, loginSite } from './login.js'
import { getSecret, hostOf, loadSites, normalizeUrl, saveSites } from './store.js'

export const name = 'local-auto-login'

const zh = (caps) => !String(caps?.locale ?? '').startsWith('en')

const state = {
  sites: loadSites(),
  selected: '',
  draftUrl: '',
  draftUser: '',
  message: '',
}

function siteId(host, username) {
  return `${host}|${String(username ?? '').trim().toLowerCase()}`
}

function selectedSite() {
  return state.sites.find((site) => site.id === state.selected)
}

function persist() {
  saveSites(state.sites)
}

export function apply(ctx) {
  ctx.inject(['dshGo'], (scopeCtx) => {
    const dshGo = scopeCtx.dshGo

    dshGo.on('open-login', () => ({ open: 'panel:login' }))

    dshGo.panel('login', {
      view: (_scope, caps) => {
        const cn = zh(caps)
        return {
          v: 2,
          type: 'stack',
          title: cn ? '自动登录' : 'Auto login',
          children: [
            {
              type: 'text',
              text: cn
                ? '保存站点后，密码在终端里输入一次；之后点「登录」自动填表，cookie 只留在本机。'
                : 'Save a site, type the password once in the terminal, then tap Log in. Cookies stay on this phone.',
            },
            { type: 'list', items: { $: 'data.items' } },
            {
              type: 'textField',
              label: cn ? '网址' : 'URL',
              bind: 'data.draftUrl',
              placeholder: 'https://github.com/login',
              onChange: 'set-url',
            },
            {
              type: 'textField',
              label: cn ? '账号' : 'Account',
              bind: 'data.draftUser',
              placeholder: cn ? '邮箱或用户名' : 'email or username',
              onChange: 'set-user',
            },
            { type: 'callout', tone: 'info', text: { $: 'data.hint' } },
            {
              type: 'actions',
              items: [
                { label: cn ? '保存站点' : 'Save site', action: 'add', icon: 'save' },
                { label: cn ? '登录' : 'Log in', action: 'login', icon: 'check', style: 'primary' },
                { label: cn ? '抓页面' : 'Fetch page', action: 'fetch', icon: 'globe' },
                { label: cn ? '删除' : 'Remove', action: 'remove', icon: 'delete' },
              ],
            },
          ],
        }
      },
      data: (_scope, emit, caps) => {
        const cn = zh(caps)
        emit({
          items: state.sites.map((site) => ({
            title: site.host,
            subtitle: `${site.username}${site.lastLoginAt !== undefined ? ` · ${cn ? '上次登录' : 'last login'} ${new Date(site.lastLoginAt).toLocaleString()}` : ''}`,
            trailing: site.id === state.selected ? (cn ? '已选' : 'selected') : '',
            action: { id: 'select', args: { id: site.id } },
          })),
          draftUrl: state.draftUrl,
          draftUser: state.draftUser,
          hint: cn
            ? '密码这样输入一次：node ~/.dsh/dsh-go/plugins/local-auto-login/bin/add.mjs'
            : 'Type the password once: node ~/.dsh/dsh-go/plugins/local-auto-login/bin/add.mjs',
        })
        return () => {}
      },
      actions: {
        select: (_scope, event) => {
          const id = String(event?.value?.id ?? '')
          const site = state.sites.find((entry) => entry.id === id)
          if (site === undefined) return { toast: '没找到这个站点' }
          state.selected = id
          state.draftUrl = site.url
          state.draftUser = site.username
          return { refresh: true }
        },
        'set-url': (_scope, event) => {
          state.draftUrl = String(event?.value ?? '').trim()
          return {}
        },
        'set-user': (_scope, event) => {
          state.draftUser = String(event?.value ?? '').trim()
          return {}
        },
        add: (_scope, event) => {
          const cn = zh({ locale: event?.locale })
          const url = normalizeUrl(state.draftUrl)
          const username = state.draftUser.trim()
          const host = hostOf(url)
          if (host === '' || username === '') {
            return { toast: cn ? '先填网址和账号' : 'URL and account first' }
          }
          const id = siteId(host, username)
          const existing = state.sites.find((site) => site.id === id)
          if (existing === undefined) {
            state.sites.unshift({ id, host, url, username, lastLoginAt: undefined })
          } else {
            existing.url = url
            existing.username = username
          }
          state.selected = id
          persist()
          return { refresh: true, toast: cn ? `已保存 ${host}` : `Saved ${host}` }
        },
        login: (_scope, event) => {
          const cn = zh({ locale: event?.locale })
          return {
            pending: { label: cn ? '正在登录' : 'Logging in', timeoutMs: 60_000 },
            result: async () => {
              const site = selectedSite()
              if (site === undefined) return { toast: cn ? '先在列表里选一个站点' : 'Pick a site first' }
              const password = getSecret(site.host, site.username)
              if (password === '') {
                return { toast: cn ? '还没有密码：先在终端跑 bin/add.mjs' : 'No password yet: run bin/add.mjs' }
              }
              try {
                const outcome = await loginSite({ url: site.url, username: site.username, password })
                if (!outcome.ok) return { toast: outcome.message.slice(0, 40) }
                site.lastLoginAt = Date.now()
                state.message = outcome.message
                persist()
                return { refresh: true, toast: outcome.message.slice(0, 40) }
              } catch (error) {
                return { toast: (cn ? '登录失败：' : 'Login failed: ') + String(error?.message ?? error).slice(0, 30) }
              }
            },
          }
        },
        fetch: (_scope, event) => {
          const cn = zh({ locale: event?.locale })
          return {
            pending: { label: cn ? '正在抓页面' : 'Fetching', timeoutMs: 30_000 },
            result: async () => {
              const site = selectedSite()
              if (site === undefined) return { toast: cn ? '先选一个站点' : 'Pick a site first' }
              try {
                const page = await fetchWithCookies(site.url)
                return {
                  toast: `${page.status} · ${page.title || page.finalUrl}`.slice(0, 40),
                }
              } catch (error) {
                return { toast: (cn ? '抓取失败：' : 'Fetch failed: ') + String(error?.message ?? error).slice(0, 30) }
              }
            },
          }
        },
        remove: (_scope, event) => {
          const cn = zh({ locale: event?.locale })
          const site = selectedSite()
          if (site === undefined) return { toast: cn ? '先选一个站点' : 'Pick a site first' }
          state.sites = state.sites.filter((entry) => entry.id !== site.id)
          state.selected = ''
          persist()
          return { refresh: true, toast: cn ? `已删除 ${site.host}` : `Removed ${site.host}` }
        },
      },
    })

  })
}
