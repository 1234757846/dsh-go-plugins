// local-auto-login — 保存站点账号后一键自动填表登录，cookie 只留在本机。
//
// 站点和密码在终端里添加一次（bin/add.mjs），面板只负责选择、登录、抓页面。
// 这样密码不经过对话和视图，也不依赖 App 的输入框组件。
import { fetchWithCookies, loginSite } from './login.js'
import { getSecret, loadSites, saveSites } from './store.js'

export const name = 'local-auto-login'

const zh = (caps) => !String(caps?.locale ?? '').startsWith('en')

const state = {
  sites: loadSites(),
  selected: '',
}

function selectedSite() {
  return state.sites.find((site) => site.id === state.selected)
}

export function apply(ctx) {
  ctx.inject(['dshGo'], (scopeCtx) => {
    const dshGo = scopeCtx.dshGo

    dshGo.on('open-login', () => ({ open: 'panel:login' }))

    dshGo.panel('login', {
      view: (_scope, caps) => {
        const cn = zh(caps)
        return {
          v: 1,
          type: 'stack',
          title: cn ? '自动登录' : 'Auto login',
          children: [
            {
              type: 'text',
              text: cn
                ? '站点在终端里添加一次：node ~/.dsh/dsh-go/plugins/local-auto-login/bin/add.mjs（网址可只填域名，会自动补 https）。'
                : 'Add a site once in the terminal: node ~/.dsh/dsh-go/plugins/local-auto-login/bin/add.mjs',
            },
            { type: 'list', items: { $: 'data.items' } },
            { type: 'callout', tone: 'info', text: { $: 'data.hint' } },
            {
              type: 'actions',
              items: [
                { label: cn ? '登录' : 'Log in', action: 'login', icon: 'check', style: 'primary' },
                { label: cn ? '打开浏览器' : 'Open browser', action: 'open', icon: 'browser' },
                { label: cn ? '抓页面' : 'Fetch page', action: 'fetch', icon: 'globe' },
                { label: cn ? '删除' : 'Remove', action: 'remove', icon: 'delete' },
              ],
            },
          ],
        }
      },
      data: (_scope, emit, caps) => {
        const cn = zh(caps)
        const site = selectedSite()
        emit({
          items: state.sites.map((entry) => ({
            title: entry.host,
            subtitle: `${entry.username}${entry.lastLoginAt !== undefined ? ` · ${cn ? '上次登录' : 'last login'} ${new Date(entry.lastLoginAt).toLocaleString()}` : ''}`,
            trailing: entry.id === state.selected ? (cn ? '已选' : 'selected') : '',
            action: { id: 'select', args: { id: entry.id } },
          })),
          hint: site === undefined
            ? (cn ? '先点一个站点选中它' : 'Pick a site first')
            : (cn ? `已选 ${site.host}，点「登录」自动填表` : `Selected ${site.host}`),
        })
        return () => {}
      },
      actions: {
        select: (_scope, event) => {
          const id = String(event?.value?.id ?? '')
          if (!state.sites.some((entry) => entry.id === id)) return { toast: '没找到这个站点' }
          state.selected = id
          return { refresh: true }
        },
        open: (_scope, event) => {
          const cn = zh({ locale: event?.locale })
          const site = selectedSite()
          if (site === undefined) return { toast: cn ? '先点一个站点选中它' : 'Pick a site first' }
          return { link: site.url, toast: cn ? '在浏览器里完成登录，回来点「抓页面」确认' : 'Finish in the browser, then tap Fetch page' }
        },
        reload: () => {
          state.sites = loadSites()
          if (!state.sites.some((entry) => entry.id === state.selected)) state.selected = ''
          return { refresh: true, toast: `已刷新：${state.sites.length} 个站点` }
        },
        login: (_scope, event) => {
          const cn = zh({ locale: event?.locale })
          return {
            pending: { label: cn ? '正在登录' : 'Logging in', timeoutMs: 60_000 },
            result: async () => {
              const site = selectedSite()
              if (site === undefined) return { toast: cn ? '先点一个站点选中它' : 'Pick a site first' }
              const password = getSecret(site.host, site.username)
              if (password === '') {
                return { toast: cn ? '还没有密码：先在终端跑 bin/add.mjs' : 'No password yet: run bin/add.mjs' }
              }
              try {
                const outcome = await loginSite({ url: site.url, username: site.username, password })
                if (!outcome.ok) {
                  const needsBrowser = /验证|2FA|浏览器|captcha/i.test(outcome.message)
                  return needsBrowser
                    ? { link: site.url, toast: outcome.message.slice(0, 40) }
                    : { toast: outcome.message.slice(0, 40) }
                }
                site.lastLoginAt = Date.now()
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
              if (site === undefined) return { toast: cn ? '先点一个站点选中它' : 'Pick a site first' }
              try {
                const page = await fetchWithCookies(site.url)
                return { toast: `${page.status} · ${page.title || page.finalUrl}`.slice(0, 40) }
              } catch (error) {
                return { toast: (cn ? '抓取失败：' : 'Fetch failed: ') + String(error?.message ?? error).slice(0, 30) }
              }
            },
          }
        },
        remove: (_scope, event) => {
          const cn = zh({ locale: event?.locale })
          const site = selectedSite()
          if (site === undefined) return { toast: cn ? '先点一个站点选中它' : 'Pick a site first' }
          state.sites = state.sites.filter((entry) => entry.id !== site.id)
          state.selected = ''
          saveSites(state.sites)
          return { refresh: true, toast: cn ? `已删除 ${site.host}` : `Removed ${site.host}` }
        },
      },
    })
  })
}
