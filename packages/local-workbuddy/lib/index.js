// local-workbuddy — wire the WorkBuddy gateway into DSH.
//
// Host half only: the manifest (package.json "dshGo") declares the capsule, the
// status strip and the panel; this file probes the gateway, feeds the strip and
// the panel, writes the gateway's model catalog into this profile's patch layer,
// and keeps the daily check-in from being missed.
import fs from 'node:fs'
import path from 'node:path'
import { apiKey, baseURL, checkin, checkModels, dshHome, overview, probe, testChat } from './gateway.js'
import { launchApp } from './launch.js'
import { defaultProvider, readApplied, sync } from './config.js'
import { displayName, modelSubtitle, nameCatalog, orderedModels } from './names.js'
import { panelView, stripText } from './view.js'

export const name = 'local-workbuddy'

const PANEL_POLL_MS = 45_000
const STRIP_POLL_MS = 90_000
const CHECKIN_MAX_ATTEMPTS = 3
const PROVIDER_ID = process.env.WORKBUDDY_PROVIDER || 'workbuddy'

const localDate = () => {
  const now = new Date()
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`
}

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
    usable: [],
    unusable: [],
    checkedModelsAt: 0,
  }
  /** panel data emitters */
  const panelEmitters = new Set()
  /** strip emitters -> how to render their line (locale + session gating) */
  const stripEmitters = new Map()
  state.selectedUid = readSelectedAccount()
  let inflight = null
  let autoBusy = false
  let lastLaunchAt = 0
  state.launch = null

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

  /** Cached availability, only when measured today and covering these models. */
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

  /** Models we trust: measured ones, or all before any measurement. */
  function usableModels() {
    return state.checkedModelsAt !== 0 ? state.usable : state.models
  }

  function snapshot() {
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
      notice = '正在检查网关…'
    } else if (apiKey() === '') {
      notice = '还没配密钥：在 WorkBuddy 控制台生成 API 密钥，存成凭据 WORKBUDDY_API_KEY'
    } else if (!state.online) {
      const woke = state.launch === null
        ? ''
        : state.launch.ok
          ? '；已自动拉起 WorkBuddy App，等它起来再点刷新'
          : `；自动拉起失败（${state.launch.reason === 'no-adb' ? '环境里没有 adb' : state.launch.reason === 'no-device' ? 'ADB 没连上手机' : state.launch.reason}）`
      notice = `网关没响应（${errorText(state.error)}）：需要 WorkBuddy 控制台开着${woke}`
    } else if (state.unusable.length > 0) {
      notice = `网关在线：${state.usable.length} 个可用、${state.unusable.length} 个不可用；同步时只写可用的`
    } else if (state.missing > 0) {
      notice = `网关在线，有 ${state.modelCount} 个模型，DSH 里还差 ${state.missing} 个；点「同步到 DSH」接入`
    } else if (!state.checkinDone) {
      notice = `网关在线，${state.modelCount} 个模型都已接入；今天还没签到，点「签到」`
    } else {
      notice = `网关在线，${state.modelCount} 个模型都已接入，今天已签到`
    }

    const failed = new Map(state.unusable.map((entry) => [entry.model.id, entry.reason]))
    const ordered = orderedModels(state.models)
    const names = nameCatalog(ordered)
    // The console's own usage table: credits actually billed per 1k tokens,
    // keyed by the bare model name (「hy4flash-free」, not 「cn:hy4flash-free」).
    // Max across accounts, so a free sample never hides a real charge.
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
    const items = ordered.map((model) => {
      const reason = failed.get(model.id)
      return {
        title: names.get(model.id) ?? displayName(model),
        subtitle: reason !== undefined
          ? `不可用：${reason.slice(0, 24)}`
          : modelSubtitle(model, { observed: bills(model) }),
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
    }
  }

  function push() {
    const data = snapshot()
    for (const emit of panelEmitters) {
      try {
        emit(data)
      } catch {}
    }
    for (const [emit, line] of stripEmitters) {
      try {
        emit(line())
      } catch {}
    }
    return data
  }

  ctx.inject(['dshGo'], (ctx) => {
    ctx.dshGo.on('open', () => ({ open: 'panel:gateway' }))

    ctx.dshGo.strip('gw', (scope, emit, caps) => {
      const line = () => ({
        text: onWorkBuddy(scope?.sessionId) ? stripText(state, caps) : '',
        tone: state.online ? 'good' : 'warn',
      })
      stripEmitters.set(emit, line)
      if (state.checkedAt === 0) void refresh()
      emit(line())
      const timer = setInterval(() => {
        void refresh()
        emit(line())
      }, STRIP_POLL_MS)
      return () => {
        stripEmitters.delete(emit)
        clearInterval(timer)
      }
    })

    ctx.dshGo.panel('gateway', {
      view: (scope, caps) => panelView(caps),
      data: (scope, emit, caps) => {
        void caps
        const data = () => {
          const base = snapshot()
          if (scope?.sessionId !== undefined && !onWorkBuddy(scope.sessionId)) {
            return { ...base, notice: '这个对话走的不是 WorkBuddy 模型，所以不会有状态条；面板本身照常可用' }
          }
          return base
        }
        panelEmitters.add(emit)
        emit(data())
        if (state.checkedAt === 0) void refresh()
        const timer = setInterval(() => {
          void refresh()
        }, PANEL_POLL_MS)
        return () => {
          panelEmitters.delete(emit)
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
            await refresh()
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
          pending: { label: '正在检测并写入', timeoutMs: 60_000 },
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
            const chosen = usableModels()
            if (chosen.length === 0) return { toast: '全部模型都不可用，暂不写入' }
            const outcome = sync(chosen)
            state.appliedIds = new Set(chosen.map((model) => model.id))
            state.appliedCount = chosen.length
            state.missing = 0
            push()
            const tail = outcome.added.length > 0 ? `新增 ${outcome.added.length}` : '已是最新'
            const skipped = state.unusable.length > 0 ? `，跳过 ${state.unusable.length} 个不可用` : ''
            return { toast: `已同步 ${outcome.total} 个可用模型（${tail}${skipped}），重启引擎后生效` }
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
      },
    })
  })

  ctx.effect(() => () => {
    panelEmitters.clear()
    stripEmitters.clear()
  })
}
