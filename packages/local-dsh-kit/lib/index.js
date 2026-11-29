// local-dsh-kit — 把 WorkBuddy 网关（单账号 + 多账号聚合）和对话备份合成一个
// 手机原生插件：一个状态条、三个面板、两个胶囊。
//
// 与旧插件的差别：
//   · 网关不再「逐个检测模型能不能用」，也不再把检测结果写进 profile；模型列表
//     直接显示你当前已经接入的这些模型和它们的价格。
//   · 浏览器桥接不再需要装 Firefox / Chromium 扩展；「搜网页」只把搜索指令放进
//     输入框，由内置的 web 搜索工具去查。
import fs from 'node:fs'
import path from 'node:path'
import { apiKey, baseURL, checkModels, checkin, dshHome, overview, probe, testChat } from './wb/gateway.js'
import { launchApp } from './wb/launch.js'
import { defaultProvider, readApplied, sync } from './wb/config.js'
import { displayName, modelSubtitle, nameCatalog, orderedModels } from './wb/names.js'
import { config as aggConfig } from './agg/config.js'
import { startEmbedded, stats } from './agg/server.js'
import { registerVault } from './vault/index.js'
import { startSearch } from './search/server.js'
import { installSearchEndpoint } from './search/install.js'
import { startWorkbuddyGateway, WORKBUDDY_BASE_URL } from './wbgate/server.js'
import { switchProviderToKit } from './wbgate/switch.js'

export const name = 'local-dsh-kit'

const PANEL_POLL_MS = 45_000
const STRIP_POLL_MS = 90_000
const CHECKIN_MAX_ATTEMPTS = 3
const PROVIDER_ID = process.env.WORKBUDDY_PROVIDER || 'workbuddy'
const AGG_API = process.env.WB_AGG_BASE || `http://${aggConfig().host}:${aggConfig().port}`
const WB_GATE = WORKBUDDY_BASE_URL.replace(/\/v1$/, '')
const wbState = { accounts: [], at: 0, authUrl: '' }

const zh = (caps) => !String(caps?.locale ?? '').startsWith('en')
const localDate = () => {
  const now = new Date()
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`
}
const fmtInt = (value) => (typeof value === 'number' ? value.toLocaleString('en-US') : '—')

/** The console words its answer for humans ("今天已签到，请明天再来"). */
function humanCheckin(message, done) {
  const text = typeof message === 'string' ? message : ''
  const upstream = text.match(/"msg"\s*:\s*"([^"]+)"/)
  if (upstream !== null) return upstream[1]
  if (text.includes('已签到')) return '今天已签到'
  return done ? '签到完成' : text.slice(0, 30)
}

export function apply(ctx) {
  const state = {
    online: false,
    error: undefined,
    models: [],
    modelCount: 0,
    appliedIds: new Set(),
    appliedCount: 0,
    missing: 0,
    latencyMs: 0,
    checkedAt: 0,
    checking: false,
    uid: '',
    nickname: '',
    credits: undefined,
    creditsTotal: undefined,
    checkinDone: false,
    checkinNote: '',
    accounts: [],
    selectedUid: '',
    launch: null,
    usable: [],
    unusable: [],
    checkedModelsAt: 0,
  }
  const agg = {
    online: false, loading: false, at: 0,
    accounts: [], totals: {}, metrics: {}, realm: [],
    routed: 0, rotated: 0, failed: 0, lastRotation: null,
  }
  const panelEmitters = new Set()
  const stripEmitters = new Map()
  state.selectedUid = readSelectedAccount()
  let inflight = null
  let autoBusy = false
  let lastLaunchAt = 0

  /** The provider this chat is sending to: the last recorded route, else the profile default. */
  function activeProvider(sessionId) {
    let sessions
    try {
      sessions = ctx.get('sessions')
    } catch {
      sessions = undefined
    }
    const session = typeof sessionId === 'string' ? sessions?.get?.(sessionId) : undefined
    if (session !== undefined && typeof session.snapshotEvents === 'function') {
      let events
      try {
        events = session.snapshotEvents()
      } catch {
        events = undefined
      }
      if (Array.isArray(events)) {
        for (let index = events.length - 1; index >= 0; index -= 1) {
          const event = events[index]
          if (event?.type === 'request/header') return event.data?.header?.config?.provider
          if (event?.type === 'model/selection') return event.data?.provider
        }
      }
    }
    try {
      return defaultProvider()
    } catch {
      return undefined
    }
  }

  /** Only chats that talk to WorkBuddy get a line; an unknown route still shows it. */
  function onWorkBuddy(sessionId) {
    const provider = activeProvider(sessionId)
    return provider === undefined || provider === PROVIDER_ID
  }

  const markerFile = () => path.join(dshHome(), 'dsh-go', 'workbuddy-checkin.json')
  const accountFile = () => path.join(dshHome(), 'dsh-go', 'workbuddy-account.json')

  function readSelectedAccount() {
    try {
      const raw = JSON.parse(fs.readFileSync(accountFile(), 'utf8'))
      if (raw && typeof raw.uid === 'string') return raw.uid
    } catch {}
    return ''
  }

  function writeSelectedAccount(uid) {
    try {
      fs.mkdirSync(path.dirname(accountFile()), { recursive: true })
      fs.writeFileSync(accountFile(), `${JSON.stringify({ uid })}\n`, 'utf8')
    } catch {}
  }

  const modelCheckFile = () => path.join(dshHome(), 'dsh-go', 'workbuddy-model-check.json')

  /** 当天检测过、且覆盖这批模型时才用缓存。 */
  function readModelCheck(models) {
    let raw
    try {
      raw = JSON.parse(fs.readFileSync(modelCheckFile(), 'utf8'))
    } catch {
      return null
    }
    const when = typeof raw?.checkedAt === 'number' ? new Date(raw.checkedAt) : new Date(0)
    const today = localDate()
    const localWhen = `${when.getFullYear()}-${String(when.getMonth() + 1).padStart(2, '0')}-${String(when.getDate()).padStart(2, '0')}`
    if (localWhen !== today || !Array.isArray(raw.usableIds) || !Array.isArray(raw.unusable)) return null
    const ids = models.map((model) => model.id)
    if (raw.usableIds.length + raw.unusable.length !== ids.length) return null
    if (!ids.every((id) => raw.usableIds.includes(id) || raw.unusable.some((entry) => entry.id === id))) return null
    return raw
  }

  function writeModelCheck(result) {
    try {
      fs.mkdirSync(path.dirname(modelCheckFile()), { recursive: true })
      fs.writeFileSync(modelCheckFile(), `${JSON.stringify({
        checkedAt: result.checkedAt,
        usableIds: result.usable.map((model) => model.id),
        unusable: result.unusable.map((entry) => ({ id: entry.model.id, reason: entry.reason })),
      })}\n`, 'utf8')
    } catch {}
  }

  function readMarker() {
    try {
      const raw = JSON.parse(fs.readFileSync(markerFile(), 'utf8'))
      if (raw && typeof raw.date === 'string') return raw
    } catch {}
    return { date: localDate(), attempts: 0, done: false }
  }

  function writeMarker(marker) {
    try {
      fs.mkdirSync(path.dirname(markerFile()), { recursive: true })
      fs.writeFileSync(markerFile(), `${JSON.stringify(marker)}\n`, 'utf8')
    } catch {}
  }

  const errorText = (code) => {
    switch (code) {
      case 'missing-key':
        return '凭据里没有 WORKBUDDY_API_KEY'
      case 'bad-key':
        return '密钥被网关拒绝（401）'
      case 'timeout':
        return '网关响应超时'
      case 'offline':
        return '连不上网关'
      default:
        return typeof code === 'string' ? `网关返回 ${code}` : '网关不可用'
    }
  }

  /** Probe once (coalesced), then push a fresh snapshot to every listener. */
  function refresh() {
    if (inflight !== null) return inflight
    state.checking = true
    inflight = (async () => {
      let [result, account] = await Promise.all([probe(), overview()])
      if (!result.online && apiKey() !== '') {
        const launched = await tryLaunch()
        if (launched) [result, account] = await Promise.all([probe(), overview()])
      }
      const applied = readApplied()
      const appliedIds = new Set(applied.modelIds)
      state.online = result.online
      state.error = result.error
      state.models = result.models
      state.modelCount = result.models.length
      const cachedCheck = readModelCheck(result.models)
      if (cachedCheck !== null) {
        state.usable = result.models.filter((model) => cachedCheck.usableIds.includes(model.id))
        state.unusable = cachedCheck.unusable.map((entry) => ({
          model: result.models.find((model) => model.id === entry.id) ?? { id: entry.id, name: entry.id },
          reason: entry.reason,
        }))
        state.checkedModelsAt = cachedCheck.checkedAt
      }
      state.appliedIds = appliedIds
      state.appliedCount = result.models.filter((model) => appliedIds.has(model.id)).length
      state.missing = Math.max(0, state.modelCount - state.appliedCount)
      state.latencyMs = result.latencyMs ?? 0
      state.checkedAt = Date.now()
      state.accounts = account.ok && Array.isArray(account.accounts) ? account.accounts : []
      const chosen =
        state.accounts.find((entry) => entry?.uid === state.selectedUid) ??
        state.accounts.find((entry) => entry?.uid === state.uid) ??
        state.accounts[0]
      if (chosen !== undefined) {
        state.uid = typeof chosen.uid === 'string' ? chosen.uid : ''
        state.selectedUid = state.uid
        state.nickname = typeof chosen.nickname === 'string' ? chosen.nickname : ''
        state.credits = typeof chosen.credits === 'number' ? chosen.credits : state.credits
        state.creditsTotal = typeof chosen.credits_total === 'number' ? chosen.credits_total : state.creditsTotal
        state.checkinDone = chosen.checkin_done === true
      }
      state.checking = false
      push()
      await autoCheckin()
      return state
    })().finally(() => {
      inflight = null
      state.checking = false
    })
    return inflight
  }

  /**
   * Wake the console app through adb when the gateway is not answering, at most
   * once every ten minutes (a launch pulls the app in front of the user).
   */
  async function tryLaunch() {
    if (Date.now() - lastLaunchAt < 10 * 60_000) return false
    lastLaunchAt = Date.now()
    let launched
    try {
      launched = await launchApp()
    } catch (error) {
      launched = { ok: false, reason: String(error?.message ?? 'launch-failed') }
    }
    state.launch = { ...launched, at: lastLaunchAt }
    if (!launched.ok) return false
    await new Promise((resolve) => setTimeout(resolve, 5000))
    return true
  }

  /**
   * The console has its own 9:00/21:00 scheduler; this is the fallback for the
   * days it never ran (app killed, phone off). Once per local day, at most a
   * few tries, and only when the console says the day is still unsigned.
   */
  async function autoCheckin() {
    if (autoBusy || !state.online || state.uid === '' || state.checkinDone) return
    const today = localDate()
    let marker = readMarker()
    if (marker.date !== today) marker = { date: today, attempts: 0, done: false }
    if (marker.done === true || marker.attempts >= CHECKIN_MAX_ATTEMPTS) return
    marker.attempts += 1
    writeMarker(marker)
    autoBusy = true
    try {
      const result = await checkin(state.uid)
      if (result.ok) {
        state.checkinDone = result.done === true
        state.checkinNote = humanCheckin(result.message, state.checkinDone)
        if (typeof result.credits === 'number') state.credits = result.credits
        if (typeof result.total === 'number') state.creditsTotal = result.total
        marker.done = state.checkinDone
        writeMarker(marker)
        push()
      }
    } finally {
      autoBusy = false
    }
  }

  /* ── 聚合网关（账号池）────────────────────────────────────────────── */

  async function getAgg(pathname) {
    const response = await fetch(`${AGG_API}${pathname}`, { signal: AbortSignal.timeout(8000) })
    if (!response.ok) throw new Error(`http-${response.status}`)
    return response.json()
  }

  async function refreshAgg() {
    if (agg.loading) return
    agg.loading = true
    push()
    try {
      const result = await getAgg('/stats')
      agg.online = true
      agg.at = Date.now()
      agg.accounts = Array.isArray(result.accounts) ? result.accounts : []
      agg.totals = result.usage?.totals ?? {}
      agg.metrics = result.usage?.metrics ?? {}
      agg.realm = Array.isArray(result.usage?.realm) ? result.usage.realm : []
      agg.routed = result.routed ?? stats().routed
      agg.rotated = result.rotated ?? stats().rotated
      agg.failed = result.failed ?? stats().failed
      agg.lastRotation = result.lastRotation ?? null
    } catch {
      agg.online = false
    } finally {
      agg.loading = false
      push()
    }
  }

  /** 插件自己的 WorkBuddy 账号（登录后由插件网关直连上游）。 */
  async function refreshWb() {
    try {
      const response = await fetch(`${WB_GATE}/panel/api/overview`, { signal: AbortSignal.timeout(10_000) })
      const body = await response.json()
      wbState.accounts = Array.isArray(body?.accounts) ? body.accounts : []
      wbState.at = Date.now()
      push()
    } catch {}
  }

  /**
   * The model list the panel shows: exactly the models this profile already has
   * for the gateway (「我现在的这些模型」), falling back to the whole catalog when
   * nothing is applied yet. Availability checks are gone on purpose.
   */
  function currentModels() {
    const applied = readApplied()
    const ids = new Set(applied.modelIds)
    const mine = state.models.filter((model) => ids.has(model.id))
    return orderedModels(mine.length > 0 ? mine : state.models)
  }

  function gatewaySnapshot(caps, sessionId) {
    const cn = zh(caps)
    const when = state.checkedAt === 0 ? null : new Date(state.checkedAt)
    const clock = when === null
      ? '—'
      : `${String(when.getHours()).padStart(2, '0')}:${String(when.getMinutes()).padStart(2, '0')}`
    const credits = typeof state.credits === 'number'
      ? (typeof state.creditsTotal === 'number' && state.creditsTotal > 0
          ? `${state.credits}/${state.creditsTotal}`
          : String(state.credits))
      : '—'

    let notice
    if (state.checkedAt === 0 && state.checking) {
      notice = cn ? '正在检查网关…' : 'Checking the gateway…'
    } else if (apiKey() === '') {
      notice = cn ? '还没配密钥：在 WorkBuddy 控制台生成 API 密钥，存成凭据 WORKBUDDY_API_KEY' : 'No API key yet: create one in the WorkBuddy console and store it as WORKBUDDY_API_KEY.'
    } else if (!state.online) {
      const woke = state.launch === null
        ? ''
        : state.launch.ok
          ? (cn ? '；已自动拉起 WorkBuddy App，等它起来再点刷新' : '; launched the WorkBuddy app, refresh in a moment')
          : (cn ? `；自动拉起失败（${state.launch.reason === 'no-adb' ? '环境里没有 adb' : state.launch.reason === 'no-device' ? 'ADB 没连上手机' : state.launch.reason}）` : '; could not launch the app')
      notice = cn
        ? `网关没响应（${errorText(state.error)}）：需要 WorkBuddy 控制台开着${woke}`
        : `Gateway not answering (${errorText(state.error)}): keep the WorkBuddy console open${woke}`
    } else if (state.unusable.length > 0) {
      notice = cn
        ? `网关在线：${state.usable.length} 个可用、${state.unusable.length} 个不可用；同步时只写可用的`
        : `Online: ${state.usable.length} usable, ${state.unusable.length} unusable; only usable ones get synced.`
    } else if (state.missing > 0) {
      notice = cn
        ? `网关在线，有 ${state.modelCount} 个模型，DSH 里还差 ${state.missing} 个；点「同步到 DSH」接入`
        : `Online with ${state.modelCount} models; ${state.missing} not in DSH yet. Tap “Sync to DSH”.`
    } else if (!state.checkinDone) {
      notice = cn
        ? `网关在线，${state.modelCount} 个模型都已接入；今天还没签到，点「签到」`
        : `Online, all ${state.modelCount} models are wired; today is not signed yet.`
    } else {
      notice = cn
        ? `网关在线，${state.modelCount} 个模型都已接入，今天已签到`
        : `Online, all ${state.modelCount} models are wired and today is signed.`
    }
    if (sessionId !== undefined && !onWorkBuddy(sessionId)) {
      notice = cn
        ? '这个对话走的不是 WorkBuddy 模型，所以不会有状态条；面板本身照常可用'
        : 'This chat does not use a WorkBuddy model, so there is no status strip; the panel still works.'
    }

    const ordered = currentModels()
    const names = nameCatalog(ordered)
    // The console's own usage table: credits actually billed per 1k tokens,
    // keyed by the bare model name. Max across accounts.
    const billed = new Map()
    for (const account of state.accounts) {
      const rows = Array.isArray(account?.model_costs) ? account.model_costs : []
      for (const row of rows) {
        const key = typeof row?.model === 'string' ? row.model : ''
        const cost = Number(row?.cost_per_1k)
        if (key === '' || !Number.isFinite(cost)) continue
        const previous = billed.get(key)
        billed.set(key, previous === undefined ? cost : Math.max(previous, cost))
      }
    }
    const bills = (model) => billed.get(String(model.id ?? '').replace(/^(cn|global):/i, ''))
    const failed = new Map(state.unusable.map((entry) => [entry.model.id, entry.reason]))
    const items = ordered.map((model) => {
      const reason = failed.get(model.id)
      return {
        title: names.get(model.id) ?? displayName(model),
        subtitle: reason !== undefined ? `不可用：${reason.slice(0, 24)}` : modelSubtitle(model, { observed: bills(model) }),
        trailing: reason !== undefined ? '不可用' : state.appliedIds.has(model.id) ? '已接入' : '待接入',
      }
    })

    return {
      onlineText: state.online ? '在线' : '离线',
      modelCount: state.online ? String(state.modelCount) : '—',
      creditsText: credits,
      checkinText: state.checkinDone ? '已签' : '待签',
      notice,
      facts: [
        { label: '网关地址', value: baseURL() },
        { label: '账号', value: state.nickname !== '' ? state.nickname : (state.uid !== '' ? state.uid.slice(0, 8) : '—') },
        { label: '今日签到', value: state.checkinDone ? `已签${state.checkinNote !== '' ? `（${state.checkinNote}）` : ''}` : '未签' },
        { label: '模型检测', value: state.checkedModelsAt === 0 ? '未检测' : `${state.usable.length} 可用 / ${state.unusable.length} 不可用` },
        { label: '已接入', value: state.online ? `${state.appliedCount}/${state.modelCount}` : '—' },
        { label: '延迟', value: state.online && state.latencyMs > 0 ? `${state.latencyMs} ms` : '—' },
        { label: '上次检查', value: clock },
      ],
      items,
      accountOptions: state.accounts.map((entry) => {
        const name = typeof entry?.nickname === 'string' && entry.nickname !== '' ? entry.nickname : String(entry?.uid ?? '').slice(0, 8)
        const credit = typeof entry?.credits === 'number' ? ` · ${entry.credits} 分` : ''
        const signed = entry?.checkin_done === true ? ' · 已签' : ''
        return { label: `${name}${credit}${signed}`, value: String(entry?.uid ?? '') }
      }),
      accountSelected: state.uid,
      // 聚合账号池
      aggStatus: agg.loading ? '检查中' : agg.online ? '在线' : '离线',
      aggAccounts: fmtInt(agg.accounts.length),
      aggRotated: fmtInt(agg.rotated),
      aggCredits: typeof agg.totals?.credits === 'number' ? agg.totals.credits.toFixed(2) : '—',
      aggTokens: typeof agg.totals?.total_tokens === 'number' ? fmtInt(agg.totals.total_tokens) : '—',
      aggRate: typeof agg.metrics?.successRate === 'number' ? `${agg.metrics.successRate.toFixed(1)}%` : '—',
      aggNote: !agg.online
        ? '聚合网关离线：多账号池没有启动或端口没通'
        : agg.rotated > 0
          ? `已自动换号 ${agg.rotated} 次，模型保持不变`
          : '遇限流 / 额度不足 / 无权限会自动换下一个账号，模型不变',
      aggRows: agg.accounts.map((entry) => [
        entry.nickname || String(entry.uid ?? '').slice(0, 8),
        typeof entry.credits === 'number'
          ? `${fmtInt(entry.credits)}${typeof entry.creditsTotal === 'number' && entry.creditsTotal > 0 ? `/${fmtInt(entry.creditsTotal)}` : ''}`
          : '—',
        entry.cooling ? '冷却中' : entry.disabled ? '禁用' : '可用',
      ]),
      aggEndpoint: AGG_API,
      aggRouted: fmtInt(agg.routed),
      aggFailed: fmtInt(agg.failed),
      wbEndpoint: WORKBUDDY_BASE_URL,
      wbAuthUrl: wbState.authUrl,
      wbItems: wbState.accounts.map((account) => ({
        title: account.nickname || String(account.uid ?? '').slice(0, 8),
        subtitle: typeof account.remain === 'number'
          ? `${account.remain}${typeof account.total === 'number' && account.total > 0 ? `/${account.total}` : ''} 分 · ${account.realm === 'global' ? '国际' : '中国'}`
          : account.realm === 'global' ? '国际' : '中国',
        trailing: '插件',
      })),
    }
  }

  function stripLine(caps, sessionId) {
    const cn = zh(caps)
    if (!onWorkBuddy(sessionId)) return { text: '' }
    if (state.checkedAt === 0 && state.checking) return { text: cn ? '网关检查中' : 'Gateway checking', tone: 'warn' }
    if (!state.online) return { text: cn ? '网关未连接' : 'Gateway offline', tone: 'warn' }
    const sign = state.checkinDone ? (cn ? '已签' : 'signed') : (cn ? '待签' : 'due')
    return {
      text: cn ? `WorkBuddy ${state.modelCount} 模型 · ${sign}` : `WorkBuddy ${state.modelCount} models · ${sign}`,
      tone: 'good',
    }
  }

  function push() {
    for (const entry of panelEmitters) {
      try {
        entry.emit(gatewaySnapshot(entry.caps, entry.sessionId))
      } catch {}
    }
    for (const [emit, line] of stripEmitters) {
      try {
        emit(line())
      } catch {}
    }
  }

  function gatewayView(caps) {
    const cn = zh(caps)
    return {
      v: 1,
      type: 'stack',
      title: cn ? '网关' : 'Gateway',
      children: [
        {
          type: 'row',
          children: [
            { type: 'metric', label: cn ? '状态' : 'Status', value: { $: 'data.onlineText' } },
            { type: 'metric', label: cn ? '积分' : 'Credits', value: { $: 'data.creditsText' } },
            { type: 'metric', label: cn ? '今日签到' : 'Check-in', value: { $: 'data.checkinText' } },
          ],
        },
        { type: 'callout', tone: 'info', text: { $: 'data.notice' } },
        { type: 'text', text: cn ? '用哪个账号（切换后签到和积分都跟着它）' : 'Account in use', tone: 'muted' },
        { type: 'options', id: 'account-pick', options: { $: 'data.accountOptions' }, selected: { $: 'data.accountSelected' } },
        { type: 'keyValue', items: { $: 'data.facts' } },
        {
          type: 'actions',
          items: [
            { label: cn ? '同步到 DSH' : 'Sync to DSH', action: 'apply', icon: 'download', style: 'primary' },
            { label: cn ? '刷新' : 'Refresh', action: 'refresh', icon: 'refresh' },
            { label: cn ? '签到' : 'Check in', action: 'checkin', icon: 'check' },
            { label: cn ? '试网关' : 'Test', action: 'test', icon: 'play' },
          ],
        },
        { type: 'text', text: cn ? '你现在的这些模型' : 'Your models', tone: 'muted' },
        { type: 'list', items: { $: 'data.items' } },
        {
          type: 'actions',
          items: [
            { label: cn ? '检测模型' : 'Check models', action: 'check', icon: 'search' },
          ],
        },
        { type: 'text', text: cn ? '聚合账号池（多账号自动换号）' : 'Account pool', tone: 'muted' },
        {
          type: 'row',
          children: [
            { type: 'metric', label: cn ? '状态' : 'Status', value: { $: 'data.aggStatus' } },
            { type: 'metric', label: cn ? '账号' : 'Accounts', value: { $: 'data.aggAccounts' } },
            { type: 'metric', label: cn ? '自动换号' : 'Rotations', value: { $: 'data.aggRotated' } },
          ],
        },
        { type: 'callout', tone: 'info', text: { $: 'data.aggNote' } },
        {
          type: 'row',
          children: [
            { type: 'metric', label: cn ? '累计积分' : 'Credits used', value: { $: 'data.aggCredits' } },
            { type: 'metric', label: cn ? '总 Token' : 'Tokens', value: { $: 'data.aggTokens' } },
            { type: 'metric', label: cn ? '成功率' : 'Success rate', value: { $: 'data.aggRate' } },
          ],
        },
        { type: 'table', columns: [cn ? '账号' : 'Account', cn ? '额度' : 'Credits', cn ? '状态' : 'Status'], rows: { $: 'data.aggRows' } },
        {
          type: 'keyValue',
          items: [
            [cn ? '聚合接口' : 'Endpoint', { $: 'data.aggEndpoint' }],
            [cn ? '已转发' : 'Routed', { $: 'data.aggRouted' }],
            [cn ? '失败' : 'Failed', { $: 'data.aggFailed' }],
          ],
        },
        {
          type: 'actions',
          items: [
            { label: cn ? '刷新聚合' : 'Refresh pool', action: 'agg-refresh', icon: 'refresh' },
            { label: cn ? '复制聚合地址' : 'Copy URL', action: 'agg-copy', icon: 'copy' },
          ],
        },
        { type: 'text', text: cn ? '插件 WorkBuddy 账号（重新登录一次，聊天 / 模型 / 签到就不经过控制台）' : 'WorkBuddy accounts in this plugin', tone: 'muted' },
        { type: 'list', items: { $: 'data.wbItems' } },
        {
          type: 'actions',
          items: [
            { label: cn ? '登录 WorkBuddy' : 'Log in', action: 'wb-login', icon: 'user' },
            { label: cn ? '完成登录' : 'Finish login', action: 'wb-poll', icon: 'check' },
            { label: cn ? '签到' : 'Check in', action: 'wb-checkin', icon: 'calendar' },
            { label: cn ? '切到插件网关' : 'Use plugin gateway', action: 'wb-switch', icon: 'refresh' },
          ],
        },
        { type: 'text', text: { $: 'data.wbAuthUrl' }, tone: 'muted' },
        {
          type: 'actions',
          items: [
            { label: cn ? '打开授权页' : 'Open auth page', action: 'wb-open-auth', icon: 'browser' },
            { label: cn ? '复制授权链接' : 'Copy auth link', action: 'wb-copy-auth', icon: 'copy' },
          ],
        },
        { type: 'text', text: cn ? '内置搜索：127.0.0.1:7875（Bing 抓取 + 网页正文）' : 'Built-in search: 127.0.0.1:7875 (Bing + page text)', tone: 'muted' },
      ],
    }
  }

  // The embedded account-pool gateway, started once when the engine mounts us.
  const stopGateway = startEmbedded()
  // 插件自带的 WorkBuddy 网关（登录 / 模型 / 聊天 / 签到 / 额度）。
  const stopWbGateway = startWorkbuddyGateway()
  // 内置搜索 / 抓取：把引擎的 Web search 端点指到这里，不依赖 WorkBuddy 控制台。
  const stopSearch = startSearch()
  try {
    installSearchEndpoint()
  } catch {}

  ctx.inject(['dshGo'], (scopeCtx) => {
    const dshGo = scopeCtx.dshGo
    dshGo.on('open-kit', () => ({ open: 'panel:gateway' }))
    dshGo.on('web-search', (scope, event) => ({
      insert: zh({ locale: event?.locale }) ? '用内置 web 搜索查一下：' : 'Search the web for: ',
    }))

    dshGo.strip('gw', (scope, emit, caps) => {
      const line = () => stripLine(caps, scope?.sessionId)
      stripEmitters.set(emit, line)
      if (state.checkedAt === 0) void refresh()
      if (agg.at === 0) void refreshAgg()
      emit(line())
      const timer = setInterval(() => {
        void refresh()
        emit(line())
      }, STRIP_POLL_MS)
      timer.unref?.()
      return () => {
        stripEmitters.delete(emit)
        clearInterval(timer)
      }
    })

    dshGo.panel('gateway', {
      view: (scope, caps) => gatewayView(caps),
      data: (scope, emit, caps) => {
        const entry = { emit, caps, sessionId: scope?.sessionId }
        panelEmitters.add(entry)
        if (state.checkedAt === 0) void refresh()
        if (agg.at === 0) void refreshAgg()
        if (wbState.at === 0) void refreshWb()
        emit(gatewaySnapshot(caps, scope?.sessionId))
        const timer = setInterval(() => {
          void refresh()
          void refreshAgg()
        }, PANEL_POLL_MS)
        timer.unref?.()
        return () => {
          panelEmitters.delete(entry)
          clearInterval(timer)
        }
      },
      actions: {
        'account-pick': (scope, event) => ({
          pending: { label: '正在切换账号', timeoutMs: 20_000 },
          result: async () => {
            const uid = String(event?.value?.value ?? event?.value ?? '').trim()
            if (uid === '') return { toast: '没拿到账号' }
            state.selectedUid = uid
            writeSelectedAccount(uid)
            await refresh()
            const shown = state.nickname !== '' ? state.nickname : uid.slice(0, 8)
            const signed = state.checkinDone ? '已签' : '待签'
            return { toast: `已切到 ${shown} · ${signed}`.slice(0, 40) }
          },
        }),
        refresh: () => ({
          pending: { label: '正在刷新网关', timeoutMs: 20_000 },
          result: async () => {
            await Promise.all([refresh(), refreshAgg()])
            return { toast: state.online ? `网关在线，${state.modelCount} 个模型` : errorText(state.error) }
          },
        }),
        check: () => ({
          pending: { label: '正在逐个测模型', timeoutMs: 60_000 },
          result: async () => {
            await refresh()
            if (!state.online) return { toast: errorText(state.error) }
            const result = await checkModels(state.models)
            state.usable = result.usable
            state.unusable = result.unusable
            state.checkedModelsAt = result.checkedAt
            writeModelCheck(result)
            push()
            return { toast: `检测完：${result.usable.length} 个可用、${result.unusable.length} 个不可用` }
          },
        }),
        apply: () => ({
          pending: { label: '正在写入模型', timeoutMs: 60_000 },
          result: async () => {
            await refresh()
            if (!state.online) return { toast: errorText(state.error) }
            if (state.checkedModelsAt === 0) {
              const result = await checkModels(state.models)
              state.usable = result.usable
              state.unusable = result.unusable
              state.checkedModelsAt = result.checkedAt
              writeModelCheck(result)
            }
            const failed = new Set(state.unusable.map((entry) => entry.model.id))
            const chosen = currentModels().filter((model) => !failed.has(model.id))
            if (chosen.length === 0) return { toast: state.unusable.length > 0 ? '全部模型都不可用，暂不写入' : '网关没有可接入的模型' }
            const outcome = sync(chosen)
            state.appliedIds = new Set(chosen.map((model) => model.id))
            state.appliedCount = chosen.length
            state.missing = 0
            push()
            const tail = outcome.added.length > 0 ? `新增 ${outcome.added.length}` : '已是最新'
            return { toast: `已同步 ${outcome.total} 个模型（${tail}），重启引擎后生效` }
          },
        }),
        checkin: () => ({
          pending: { label: '正在签到', timeoutMs: 40_000 },
          result: async () => {
            if (state.uid === '') await refresh()
            if (state.uid === '') return { toast: '网关里没有账号' }
            const result = await checkin(state.uid)
            if (!result.ok) return { toast: `签到失败：${errorText(result.error)}`.slice(0, 40) }
            state.checkinDone = result.done === true
            state.checkinNote = humanCheckin(result.message, state.checkinDone)
            if (typeof result.credits === 'number') state.credits = result.credits
            if (typeof result.total === 'number') state.creditsTotal = result.total
            if (state.checkinDone) {
              const marker = readMarker()
              writeMarker({ ...marker, date: localDate(), done: true })
            }
            push()
            const credit = typeof result.credits === 'number'
              ? ` · ${result.credits}${typeof result.total === 'number' && result.total > 0 ? `/${result.total}` : ''}`
              : ''
            return { toast: `${state.checkinDone ? '已签到' : '签到未完成'}${credit}`.slice(0, 40) }
          },
        }),
        test: () => ({
          pending: { label: '正在试网关', timeoutMs: 45_000 },
          result: async () => {
            if (state.checkedAt === 0 || !state.online) await refresh()
            if (!state.online) return { toast: errorText(state.error) }
            const pick = state.models.find((model) => model.id === 'cn:auto') ?? state.models[0]
            if (pick === undefined) return { toast: '网关没有模型' }
            const answer = await testChat(pick.id)
            if (!answer.ok) return { toast: `试 ${pick.id} 失败：${errorText(answer.message)}`.slice(0, 40) }
            return { toast: `通了：${pick.id} · ${answer.latencyMs} ms` }
          },
        }),
        'agg-refresh': () => ({
          pending: { label: '刷新中', timeoutMs: 15_000 },
          result: async () => {
            await refreshAgg()
            return { toast: agg.online ? '已更新' : '连不上聚合网关' }
          },
        }),
        'agg-copy': () => ({ copy: `${AGG_API}/v1`, toast: '地址已复制' }),
        'wb-login': () => ({
          pending: { label: '正在获取授权地址', timeoutMs: 30_000 },
          result: async () => {
            const response = await fetch(`${WB_GATE}/panel/api/login/start`, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: '{}',
              signal: AbortSignal.timeout(25_000),
            })
            const body = await response.json().catch(() => ({}))
            if (!body?.authUrl) return { toast: body?.error?.message ?? '登录接口没有返回授权地址' }
            wbState.authUrl = body.authUrl
            return { copy: body.authUrl, patch: { wbAuthUrl: body.authUrl }, toast: '授权链接已复制，点「打开授权页」' }
          },
        }),
        'wb-poll': () => ({
          pending: { label: '正在确认登录', timeoutMs: 30_000 },
          result: async () => {
            const response = await fetch(`${WB_GATE}/panel/api/login/poll`, { signal: AbortSignal.timeout(25_000) })
            const body = await response.json().catch(() => ({}))
            if (!body?.done) return { toast: body?.message ?? '还没完成授权' }
            await refreshWb()
            const name = body.account?.nickname || String(body.account?.uid ?? '').slice(0, 8)
            return { toast: `已登录 ${name}`.slice(0, 40) }
          },
        }),
        'wb-checkin': () => ({
          pending: { label: '正在签到', timeoutMs: 60_000 },
          result: async () => {
            const response = await fetch(`${WB_GATE}/panel/api/checkin`, { method: 'POST', signal: AbortSignal.timeout(55_000) })
            const body = await response.json().catch(() => ({}))
            const results = Array.isArray(body?.results) ? body.results : []
            if (results.length === 0) return { toast: '还没有插件账号，先登录' }
            const ok = results.filter((entry) => entry.ok).length
            const already = results.filter((entry) => entry.already).length
            await refreshWb()
            return { toast: `签到：成功 ${ok}，已签 ${already}`.slice(0, 40) }
          },
        }),
        'wb-open-auth': () => {
          if (wbState.authUrl === '') return { toast: '先点「登录 WorkBuddy」获取授权链接' }
          return { link: wbState.authUrl, toast: '在浏览器完成授权后回来点「完成登录」' }
        },
        'wb-copy-auth': () => {
          if (wbState.authUrl === '') return { toast: '先点「登录 WorkBuddy」获取授权链接' }
          return { copy: wbState.authUrl, toast: '授权链接已复制' }
        },
        'wb-copy': () => ({ copy: WORKBUDDY_BASE_URL, toast: '网关地址已复制' }),
        'wb-switch': () => ({
          pending: { label: '正在切换模型地址', timeoutMs: 20_000 },
          result: async () => {
            const outcome = switchProviderToKit()
            if (!outcome.ok) {
              const reason = outcome.reason === 'no-workbuddy-provider' ? 'profile 里没有 workbuddy 供应商' : '写配置失败'
              return { toast: reason }
            }
            return {
              toast: outcome.changed
                ? `已切到插件网关 ${WORKBUDDY_BASE_URL}，重启引擎后生效`
                : '已经在用插件网关',
            }
          },
        }),
      },
    })

    registerVault(ctx, dshGo)
  })

  ctx.effect(() => () => {
    panelEmitters.clear()
    stripEmitters.clear()
    stopGateway?.()
    stopSearch?.()
    stopWbGateway?.()
  })
}
