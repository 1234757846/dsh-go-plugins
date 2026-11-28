// Chromium MV3 的 offscreen 文档：在这里养 WebSocket，避免 service worker 30 秒空闲被回收。
const api = globalThis.browser ?? globalThis.chrome

let socket = null
let config = null
let reconnectTimer = null
let delay = 1000
let closedByUser = false

api.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message === null || typeof message !== 'object' || message.target !== 'offscreen') return undefined
  if (message.op === 'connect') {
    config = { url: message.url, token: message.token, install: message.install ?? {} }
    closedByUser = false
    delay = 1000
    open()
    sendResponse({ ok: true })
    return undefined
  }
  if (message.op === 'send') {
    if (socket !== null && socket.readyState === 1) {
      try {
        socket.send(String(message.data))
      } catch {}
    }
    sendResponse({ ok: true })
    return undefined
  }
  if (message.op === 'close') {
    closedByUser = true
    clearTimeout(reconnectTimer)
    try {
      socket?.close()
    } catch {}
    socket = null
    sendResponse({ ok: true })
    return undefined
  }
  return undefined
})

function open() {
  if (config === null || closedByUser) return
  try {
    socket?.close()
  } catch {}
  const url = `${String(config.url).replace(/^http/i, 'ws')}/ws`
  let next
  try {
    next = new WebSocket(url)
  } catch {
    schedule()
    return
  }
  socket = next
  next.onopen = () => {
    delay = 1000
    try {
      next.send(JSON.stringify({ type: 'auth', token: config.token, install: config.install }))
    } catch {}
  }
  next.onmessage = (event) => {
    try {
      api.runtime.sendMessage({ target: 'background', frame: String(event.data) })
    } catch {}
  }
  next.onclose = () => {
    if (socket === next) socket = null
    if (closedByUser) return
    try {
      api.runtime.sendMessage({ target: 'background', event: 'closed' })
    } catch {}
    schedule()
  }
  next.onerror = () => {}
}

function schedule() {
  clearTimeout(reconnectTimer)
  reconnectTimer = setTimeout(open, delay)
  delay = Math.min(delay * 2, 30_000)
}
