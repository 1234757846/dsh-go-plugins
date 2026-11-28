// local-aggregate — the DSH face (AND the engine) of the WorkBuddy account-pool
// gateway. On load it starts an embedded OpenAI-compatible server on 7874, so
// the plugin itself is the gateway: no separate process to keep alive.
// Chinese/English follows the app's locale (caps.locale).
import { config } from './config.js'
import { startEmbedded, stats } from './server.js'

const API = process.env.WB_AGG_BASE || `http://${config().host}:${config().port}`

export const name = 'local-aggregate'

const zh = (caps) => !String(caps?.locale ?? '').startsWith('en')

async function get(pathname) {
  const response = await fetch(`${API}${pathname}`, { signal: AbortSignal.timeout(8000) })
  if (!response.ok) throw new Error(`http-${response.status}`)
  return response.json()
}

function fmtInt(value) {
  return typeof value === 'number' ? value.toLocaleString('en-US') : '—'
}

function statusOf(caps, state) {
  const cn = zh(caps)
  if (state.loading) return cn ? '检查中' : 'Checking'
  if (!state.online) return cn ? '离线' : 'Offline'
  return cn ? '在线' : 'Online'
}

export function apply(ctx) {
  const state = {
    online: false, loading: false, at: 0,
    accounts: [], totals: {}, metrics: {}, realm: [],
    routed: 0, rotated: 0, failed: 0, lastRotation: null,
  }
  const panelEmitters = new Set()
  const stripEmitters = new Map()

  function snapshot(caps) {
    const cn = zh(caps)
    const usages = state.totals ?? {}
    const credits = typeof usages.credits === 'number' ? usages.credits.toFixed(2) : '—'
    const tokens = typeof usages.total_tokens === 'number' ? fmtInt(usages.total_tokens) : '—'
    const rate = typeof state.metrics.successRate === 'number' ? `${state.metrics.successRate.toFixed(1)}%` : '—'
    const rows = state.accounts.map((entry) => [
      entry.nickname || entry.uid.slice(0, 8),
      typeof entry.credits === 'number'
        ? `${fmtInt(entry.credits)}${typeof entry.creditsTotal === 'number' && entry.creditsTotal > 0 ? `/${fmtInt(entry.creditsTotal)}` : ''}`
        : '—',
      entry.cooling ? (cn ? '冷却中' : 'Cooling') : entry.disabled ? (cn ? '禁用' : 'Off') : (cn ? '可用' : 'Ready'),
    ])
    return {
      status: statusOf(caps, state),
      endpoint: API,
      accounts: fmtInt(state.accounts.length),
      credits,
      tokens,
      rate,
      routed: fmtInt(state.routed),
      rotated: fmtInt(state.rotated),
      failed: fmtInt(state.failed),
      note: !state.online
        ? (cn ? '连不上聚合网关：先在终端运行 `wb-aggregate start`' : 'Cannot reach the aggregator. Start it with `wb-aggregate start`.')
        : state.rotated > 0
          ? (cn ? `已自动换号 ${state.rotated} 次，模型保持不变` : `Rotated ${state.rotated} times; model id unchanged.`)
          : (cn ? '遇限流/额度不足/无权限会自动换下一个账号，模型不变' : 'On rate limit / quota / permission errors, the next account is used with the same model.'),
      accountRows: rows,
      recent: Array.isArray(state.realm) ? state.realm.map((r) => [`${r.key ?? ''}`, fmtInt(r.requests ?? 0)]) : [],
    }
  }

  function push(caps) {
    for (const emit of panelEmitters) {
      try { emit(snapshot(emit.caps ?? caps)) } catch {}
    }
    for (const [emit, c] of stripEmitters) {
      try {
        const cn = zh(c)
        const text = state.online
          ? (cn ? `聚合网关 ${state.accounts.length} 号 · 已换 ${state.rotated}` : `Aggregate ${state.accounts.length} keys · ${state.rotated} rotated`)
          : (cn ? '聚合网关离线' : 'Aggregate offline')
        emit({ text, tone: state.online ? 'good' : 'warn' })
      } catch {}
    }
  }

  async function refresh() {
    state.loading = true
    push(undefined)
    try {
      const result = await get('/stats')
      state.online = true
      state.at = Date.now()
      state.accounts = Array.isArray(result.accounts) ? result.accounts : []
      state.totals = result.usage?.totals ?? {}
      state.metrics = result.usage?.metrics ?? {}
      state.realm = Array.isArray(result.usage?.realm) ? result.usage.realm : []
      state.routed = result.routed ?? stats().routed
      state.rotated = result.rotated ?? stats().rotated
      state.failed = result.failed ?? stats().failed
      state.lastRotation = result.lastRotation ?? null
    } catch {
      state.online = false
    } finally {
      state.loading = false
      push(undefined)
    }
  }

  /** Start the embedded gateway once, when the engine mounts this plugin. */
  const stopGateway = startEmbedded()

  ctx.inject(['dshGo'], (ctx) => {
    ctx.dshGo.on('open', () => ({ open: 'panel:aggregate' }))

    ctx.dshGo.strip('gw', (scope, emit, caps) => {
      stripEmitters.set(emit, caps)
      if (state.at === 0) void refresh()
      emit({ text: zh(caps) ? '聚合网关检查中' : 'Aggregate checking', tone: 'warn' })
      const timer = setInterval(() => { void refresh() }, 45_000)
      return () => { stripEmitters.delete(emit); clearInterval(timer) }
    })

    ctx.dshGo.panel('aggregate', {
      view: (scope, caps) => {
        const cn = zh(caps)
        return {
          v: 1,
          type: 'stack',
          title: cn ? '聚合网关' : 'Aggregate gateway',
          children: [
            { type: 'row', children: [
              { type: 'metric', label: cn ? '状态' : 'Status', value: { $: 'data.status' } },
              { type: 'metric', label: cn ? '账号' : 'Accounts', value: { $: 'data.accounts' } },
              { type: 'metric', label: cn ? '自动换号' : 'Rotations', value: { $: 'data.rotated' } },
            ] },
            { type: 'callout', tone: 'info', text: { $: 'data.note' } },
            { type: 'text', text: cn ? '额度与用量' : 'Credits & usage', tone: 'muted' },
            { type: 'row', children: [
              { type: 'metric', label: cn ? '累计积分' : 'Credits used', value: { $: 'data.credits' } },
              { type: 'metric', label: cn ? '总 Token' : 'Tokens', value: { $: 'data.tokens' } },
              { type: 'metric', label: cn ? '成功率' : 'Success rate', value: { $: 'data.rate' } },
            ] },
            { type: 'text', text: cn ? '账号池' : 'Account pool', tone: 'muted' },
            { type: 'table', columns: [cn ? '账号' : 'Account', cn ? '额度' : 'Credits', cn ? '状态' : 'Status'], rows: { $: 'data.accountRows' } },
            { type: 'keyValue', items: [
              [cn ? '接口地址' : 'Endpoint', { $: 'data.endpoint' }],
              [cn ? '已转发' : 'Routed', { $: 'data.routed' }],
              [cn ? '失败' : 'Failed', { $: 'data.failed' }],
            ] },
            { type: 'actions', items: [
              { label: cn ? '刷新' : 'Refresh', action: 'refresh', icon: 'refresh' },
              { label: cn ? '复制地址' : 'Copy URL', action: 'copy', icon: 'copy', style: 'primary' },
            ] },
          ],
        }
      },
      data: (scope, emit, caps) => {
        panelEmitters.add(emit)
        Object.defineProperty(emit, 'caps', { value: caps, configurable: true })
        emit(snapshot(caps))
        if (state.at === 0) void refresh()
        const timer = setInterval(() => { void refresh() }, 45_000)
        return () => { panelEmitters.delete(emit); clearInterval(timer) }
      },
      actions: {
        refresh: () => ({
          pending: { label: '刷新中', timeoutMs: 15_000 },
          result: async () => {
            await refresh()
            return { toast: state.online ? '已更新' : '连不上聚合网关' }
          },
        }),
        copy: () => ({ copy: `${API}/v1`, toast: '地址已复制' }),
      },
    })
  })

  ctx.effect(() => () => {
    panelEmitters.clear()
    stripEmitters.clear()
    stopGateway?.()
  })
}
