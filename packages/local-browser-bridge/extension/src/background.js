// 扩展后台：维护与 DSH 引擎的 WebSocket、转发命令、执行标签页与 cookie 操作。
// Chromium MV3 用 offscreen 文档保活 WebSocket；Firefox MV2 后台页常驻，直接连。
const api = globalThis.browser ?? globalThis.chrome

const STORAGE_KEY = 'dshBridge'
const DEFAULT_URL = 'http://127.0.0.1:8790'
const RECONNECT_MAX = 30_000

let state = {
  bridgeUrl: DEFAULT_URL,
  token: '',
  installId: '',
  label: '',
  status: 'idle',
  lastError: '',
  connectedAt: 0,
}
let selfSocket = null
let transport = 'self'
let reconnectDelay = 1000
let reconnectTimer = null
let offscreenCreating = null
let initialized = false

// ---------- 小工具 ----------
function callApi(fn, ...args) {
  return new Promise((resolve, reject) => {
    let settled = false
    const done = (value) => {
      if (!settled) {
        settled = true
        resolve(value)
      }
    }
    const fail = (error) => {
      if (!settled) {
        settled = true
        reject(error instanceof Error ? error : new Error(String(error)))
      }
    }
    let returned
    try {
      returned = fn(...args, (value) => {
        const error = api.runtime?.lastError
        if (error) fail(new Error(error.message))
        else done(value)
      })
    } catch (error) {
      fail(error)
      return
    }
    if (returned !== null && typeof returned === 'object' && typeof returned.then === 'function') returned.then(done, fail)
  })
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function browserName() {
  const ua = navigator.userAgent
  if (/Firefox\//.test(ua)) return 'firefox'
  if (/Edg\//.test(ua)) return 'chromium'
  return 'chromium'
}

function defaultLabel() {
  return `${browserName() === 'firefox' ? 'Firefox' : 'Chromium'} · ${navigator.platform || 'phone'}`
}

function normalizeUrl(input) {
  let text = String(input ?? '').trim()
  if (text === '') text = DEFAULT_URL
  if (!/^https?:\/\//i.test(text)) text = `http://${text}`
  text = text.replace(/\/+$/, '')
  if (!/^https?:\/\/[^\s]+$/i.test(text)) throw new Error('桥接地址要像 http://127.0.0.1:8790')
  return text
}

async function loadState() {
  const stored = await callApi(api.storage.local.get.bind(api.storage.local), STORAGE_KEY)
  const saved = stored?.[STORAGE_KEY]
  if (saved !== null && typeof saved === 'object') state = { ...state, ...saved, status: saved.token ? 'connecting' : 'unpaired' }
}

async function saveState() {
  await callApi(api.storage.local.set.bind(api.storage.local), { [STORAGE_KEY]: state })
  publishState()
}

function publishState() {
  try {
    api.runtime.sendMessage({ type: 'state', state: publicState() }).catch?.(() => {})
  } catch {}
}

function publicState() {
  return {
    bridgeUrl: state.bridgeUrl,
    installId: state.installId,
    label: state.label,
    status: state.status,
    lastError: state.lastError,
    connectedAt: state.connectedAt,
    transport,
    browser: browserName(),
    version: api.runtime.getManifest().version,
  }
}

// ---------- 传输：自己连，或交给 offscreen 文档 ----------
function supportsOffscreen() {
  return api.offscreen !== undefined && typeof api.offscreen.createDocument === 'function'
}

async function hasOffscreen() {
  try {
    if (typeof api.offscreen.hasDocument === 'function') return await api.offscreen.hasDocument()
    const contexts = await api.runtime.getContexts?.({ contextTypes: ['OFFSCREEN_DOCUMENT'] })
    return Array.isArray(contexts) && contexts.length > 0
  } catch {
    return false
  }
}

async function ensureOffscreen() {
  if (!supportsOffscreen()) return false
  if (await hasOffscreen()) return true
  if (offscreenCreating !== null) {
    await offscreenCreating
    return true
  }
  offscreenCreating = api.offscreen
    .createDocument({
      url: 'offscreen.html',
      reasons: ['WORKERS'],
      justification: '保持与本机 DSH 引擎的 WebSocket 长连接，让助手能随时驱动浏览器',
    })
    .catch(() => {})
  await offscreenCreating
  offscreenCreating = null
  return hasOffscreen()
}

async function sendFrame(frame) {
  const text = JSON.stringify(frame)
  if (transport === 'offscreen') {
    try {
      await api.runtime.sendMessage({ target: 'offscreen', op: 'send', data: text })
    } catch {}
    return
  }
  if (selfSocket !== null && selfSocket.readyState === 1) {
    try {
      selfSocket.send(text)
    } catch {}
  }
}

async function connect() {
  clearTimeout(reconnectTimer)
  reconnectTimer = null
  if (state.token === '') {
    state.status = 'unpaired'
    publishState()
    return
  }
  if (supportsOffscreen() && (await ensureOffscreen())) {
    transport = 'offscreen'
    state.status = 'connecting'
    publishState()
    await api.runtime.sendMessage({
      target: 'offscreen',
      op: 'connect',
      url: state.bridgeUrl,
      token: state.token,
      install: { browser: browserName(), label: state.label || defaultLabel() },
    })
    return
  }
  transport = 'self'
  connectSelf()
}

function connectSelf() {
  closeSelf()
  const wsUrl = `${state.bridgeUrl.replace(/^http/i, 'ws')}/ws`
  state.status = 'connecting'
  publishState()
  let socket
  try {
    socket = new WebSocket(wsUrl)
  } catch (error) {
    state.status = 'offline'
    state.lastError = String(error?.message ?? error)
    publishState()
    scheduleReconnect()
    return
  }
  selfSocket = socket
  socket.onopen = () => {
    reconnectDelay = 1000
    sendFrame({ type: 'auth', token: state.token, install: { browser: browserName(), label: state.label || defaultLabel() } })
  }
  socket.onmessage = (event) => {
    let frame
    try {
      frame = JSON.parse(event.data)
    } catch {
      return
    }
    handleFrame(frame)
  }
  socket.onclose = (event) => {
    selfSocket = null
    state.connectedAt = 0
    if (event.code === 4003) {
      onRevoked()
      return
    }
    state.status = 'offline'
    publishState()
    scheduleReconnect()
  }
  socket.onerror = () => {}
}

function closeSelf() {
  if (selfSocket === null) return
  try {
    selfSocket.close()
  } catch {}
  selfSocket = null
}

function scheduleReconnect() {
  if (state.token === '') return
  clearTimeout(reconnectTimer)
  reconnectTimer = setTimeout(() => {
    connect().catch(() => {})
  }, reconnectDelay)
  reconnectDelay = Math.min(reconnectDelay * 2, RECONNECT_MAX)
}

function onRevoked() {
  state.token = ''
  state.status = 'revoked'
  state.lastError = '令牌已被吊销，需要重新配对'
  state.connectedAt = 0
  saveState().catch(() => {})
}

// ---------- 协议 ----------
async function handleFrame(frame) {
  if (frame === null || typeof frame !== 'object') return
  switch (frame.type) {
    case 'ready':
      state.installId = String(frame.installId ?? '')
      state.status = 'connected'
      state.lastError = ''
      state.connectedAt = Date.now()
      await saveState()
      return
    case 'cmd':
      execute(frame).catch(() => {})
      return
    case 'cancel':
      cancelled.add(String(frame.id))
      return
    case 'pong':
      return
    default:
      return
  }
}

const cancelled = new Set()

async function execute(message) {
  const id = String(message.id ?? '')
  try {
    const data = await dispatch(message.cmd, message.params ?? {})
    if (cancelled.delete(id)) return
    await sendFrame({ type: 'result', id, ok: true, data })
  } catch (error) {
    if (cancelled.delete(id)) return
    await sendFrame({ type: 'result', id, ok: false, error: String(error?.message ?? error) })
  }
}

// ---------- 命令实现 ----------
async function targetTab(params) {
  if (params.tabId !== undefined) {
    const tab = await callApi(api.tabs.get.bind(api.tabs), Number(params.tabId))
    if (tab === undefined || tab === null) throw new Error('找不到这个标签页')
    return tab
  }
  let tabs = await callApi(api.tabs.query.bind(api.tabs), { active: true, lastFocusedWindow: true })
  if (!tabs || tabs.length === 0) tabs = await callApi(api.tabs.query.bind(api.tabs), { active: true })
  if (!tabs || tabs.length === 0) throw new Error('没有可用的标签页')
  return tabs[0]
}

async function inject(tabId) {
  if (api.scripting?.executeScript) {
    await callApi(api.scripting.executeScript.bind(api.scripting), { target: { tabId }, files: ['content.js'] })
    return
  }
  if (api.tabs?.executeScript) {
    await callApi(api.tabs.executeScript.bind(api.tabs), tabId, { file: 'content.js' })
    return
  }
  throw new Error('这个浏览器不支持注入页面脚本')
}

async function sendToContent(tabId, cmd, params = {}) {
  const message = { channel: 'dsh-bridge', cmd, params }
  let response
  try {
    response = await callApi(api.tabs.sendMessage.bind(api.tabs), tabId, message)
  } catch {
    await inject(tabId)
    response = await callApi(api.tabs.sendMessage.bind(api.tabs), tabId, message)
  }
  if (response === undefined || response === null) throw new Error('页面没有回应，可能还在加载：先 wait ready')
  if (response.ok !== true) throw new Error(String(response.error ?? '页面执行失败'))
  return response.data
}

async function dispatch(cmd, params) {
  switch (cmd) {
    case 'tabs': {
      const tabs = await callApi(api.tabs.query.bind(api.tabs), {})
      return {
        items: (tabs ?? []).slice(0, 40).map((tab) => ({ id: tab.id, title: tab.title ?? '', url: tab.url ?? '', active: tab.active === true })),
      }
    }
    case 'tab.select': {
      const tab = await targetTab(params)
      await callApi(api.tabs.update.bind(api.tabs), tab.id, { active: true })
      if (tab.windowId !== undefined) await callApi(api.windows.update.bind(api.windows), tab.windowId, { focused: true }).catch(() => {})
      return { detail: `已切到「${tab.title ?? ''}」` }
    }
    case 'tab.info': {
      const tab = await targetTab(params)
      return { id: tab.id, title: tab.title ?? '', url: tab.url ?? '' }
    }
    case 'open': {
      const url = String(params.url ?? '')
      if (!/^https?:\/\//i.test(url)) throw new Error('只允许 http(s) 地址')
      const tab = await callApi(api.tabs.create.bind(api.tabs), { url, active: params.active !== false })
      return { tabId: tab?.id, url: tab?.url ?? url, detail: `已打开 ${url}` }
    }
    case 'navigate': {
      const url = String(params.url ?? '')
      if (!/^https?:\/\//i.test(url)) throw new Error('只允许 http(s) 地址')
      const tab = await targetTab(params)
      await callApi(api.tabs.update.bind(api.tabs), tab.id, { url })
      return { detail: `已导航到 ${url}` }
    }
    case 'reload': {
      const tab = await targetTab(params)
      await callApi(api.tabs.reload.bind(api.tabs), tab.id)
      return { detail: '已重新加载' }
    }
    case 'back':
    case 'forward': {
      const tab = await targetTab(params)
      if (typeof api.tabs.goBack === 'function' && typeof api.tabs.goForward === 'function') {
        await callApi((cmd === 'back' ? api.tabs.goBack : api.tabs.goForward).bind(api.tabs), tab.id)
      } else {
        await sendToContent(tab.id, 'history', { direction: cmd })
      }
      return { detail: cmd === 'back' ? '已后退' : '已前进' }
    }
    case 'screenshot': {
      const tab = await targetTab(params)
      if (typeof api.tabs.captureVisibleTab !== 'function') throw new Error('这个浏览器不支持截图 API')
      const dataUrl = await callApi(api.tabs.captureVisibleTab.bind(api.tabs), tab.windowId ?? null, { format: 'png' })
      const base64 = String(dataUrl ?? '').replace(/^data:image\/\w+;base64,/, '')
      if (base64 === '') throw new Error('截图失败')
      let viewport = { width: 0, height: 0 }
      try {
        viewport = await sendToContent(tab.id, 'viewport')
      } catch {}
      return { data: base64, mimeType: 'image/png', width: viewport.width, height: viewport.height }
    }
    case 'cookies':
      return await cookiesMetadata(params)
    case 'ping':
      return { pong: true, version: api.runtime.getManifest().version }
    default: {
      const tab = await targetTab(params)
      const contentParams = { ...params }
      delete contentParams.tabId
      return await sendToContent(tab.id, cmd, contentParams)
    }
  }
}

async function cookiesMetadata(params) {
  const tab = await targetTab(params)
  const url = String(params.url ?? tab.url ?? '')
  if (url === '') throw new Error('这一页没有可用的 URL')
  if (api.cookies?.getAll) {
    const list = await callApi(api.cookies.getAll.bind(api.cookies), { url })
    return {
      items: (list ?? []).map((cookie) => ({
        name: cookie.name,
        domain: cookie.domain,
        path: cookie.path,
        secure: cookie.secure === true,
        httpOnly: cookie.httpOnly === true,
        session: cookie.session === true,
        expirationDate: cookie.expirationDate,
      })),
      source: 'cookies-api',
    }
  }
  // Firefox Android 没有 cookies API：只读页面 document.cookie 的名字，连值都不取。
  const names = await sendToContent(tab.id, 'cookie-names')
  return { items: names.items ?? [], source: 'document.cookie' }
}

// ---------- 配对与设置 ----------
async function pair({ url, code, label }) {
  const base = normalizeUrl(url)
  const trimmed = String(code ?? '').trim()
  if (trimmed === '') throw new Error('先填一次性配对码')
  let response
  try {
    response = await fetch(`${base}/pair`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: trimmed, install: { browser: browserName(), label: label || defaultLabel() } }),
    })
  } catch (error) {
    throw new Error(`连不上桥接 ${base}：确认 DSH 面板里桥接已开启（${String(error?.message ?? error)}）`)
  }
  let body
  try {
    body = await response.json()
  } catch {
    throw new Error(`桥接返回了看不懂的内容（HTTP ${response.status}）`)
  }
  if (body.ok !== true) throw new Error(String(body.error ?? `配对失败（HTTP ${response.status}）`))
  state.bridgeUrl = base
  state.token = String(body.token)
  state.installId = String(body.install?.id ?? '')
  state.label = String(body.install?.label ?? label ?? defaultLabel())
  state.status = 'connecting'
  state.lastError = ''
  await saveState()
  await connect()
  return publicState()
}

async function disconnect(forget = true) {
  closeSelf()
  if (transport === 'offscreen') {
    try {
      await api.runtime.sendMessage({ target: 'offscreen', op: 'close' })
    } catch {}
  }
  if (forget) {
    state.token = ''
    state.installId = ''
    state.status = 'unpaired'
  }
  await saveState()
  return publicState()
}

// ---------- 消息入口 ----------
api.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message === null || typeof message !== 'object') return undefined
  if (message.target === 'background' && typeof message.frame === 'string') {
    try {
      handleFrame(JSON.parse(message.frame))
    } catch {}
    return undefined
  }
  if (message.target === 'background' && message.event === 'closed') {
    state.status = 'offline'
    state.connectedAt = 0
    publishState()
    scheduleReconnect()
    return undefined
  }
  if (message.type === 'get-state') {
    sendResponse(publicState())
    return undefined
  }
  if (message.type === 'pair') {
    pair(message).then(
      (value) => sendResponse({ ok: true, state: value }),
      (error) => sendResponse({ ok: false, error: String(error?.message ?? error) }),
    )
    return true
  }
  if (message.type === 'disconnect') {
    disconnect(message.forget !== false).then(
      (value) => sendResponse({ ok: true, state: value }),
      (error) => sendResponse({ ok: false, error: String(error?.message ?? error) }),
    )
    return true
  }
  if (message.type === 'reconnect') {
    connect().then(
      () => sendResponse({ ok: true, state: publicState() }),
      (error) => sendResponse({ ok: false, error: String(error?.message ?? error) }),
    )
    return true
  }
  return undefined
})

api.alarms?.onAlarm.addListener((alarm) => {
  if (alarm.name !== 'dsh-bridge-keepalive') return
  if (state.status === 'connected' && (transport === 'offscreen' || selfSocket !== null)) return
  connect().catch(() => {})
})

async function boot() {
  if (initialized) return
  initialized = true
  await loadState()
  try {
    await api.alarms.create('dsh-bridge-keepalive', { periodInMinutes: 1 })
  } catch {}
  if (state.token !== '') await connect()
  else {
    state.status = 'unpaired'
    publishState()
  }
}

api.runtime.onStartup?.addListener(() => {
  initialized = false
  boot().catch(() => {})
})
api.runtime.onInstalled?.addListener(() => {
  initialized = false
  boot().catch(() => {})
})

boot().catch(() => {})

// popup 打开时也可能来问一次
globalThis.__dshBridgeBackgroundReady = true
