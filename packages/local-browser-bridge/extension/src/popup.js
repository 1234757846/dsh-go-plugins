// 扩展弹窗：填桥接地址 + 一次性配对码，看连接状态。
const api = globalThis.browser ?? globalThis.chrome
const $ = (id) => document.getElementById(id)

const STATUS_TEXT = {
  connected: '已连接',
  connecting: '连接中',
  offline: '离线',
  unpaired: '未配对',
  revoked: '令牌已吊销',
  idle: '未配对',
}

let current = null

function render(state) {
  current = state
  const pill = $('status')
  const status = state?.status ?? 'idle'
  pill.textContent = STATUS_TEXT[status] ?? status
  pill.className = `pill ${status}`
  if (document.activeElement !== $('url') && state?.bridgeUrl) $('url').value = state.bridgeUrl
  if (document.activeElement !== $('label') && state?.label) $('label').value = state.label
  const parts = []
  if (state?.browser) parts.push(`${state.browser} · v${state.version}`)
  if (state?.transport) parts.push(state.transport === 'offscreen' ? '后台保活' : '后台页')
  if (state?.installId) parts.push(`安装 ${state.installId}`)
  if (state?.lastError) parts.push(state.lastError)
  $('meta').textContent = parts.join(' · ')
  const hint = $('hint')
  hint.classList.toggle('error', status === 'revoked')
  if (status === 'revoked') hint.textContent = '令牌已被吊销：回到 DSH 面板重新生成配对码，再配一次。'
  else if (status === 'connected') hint.textContent = '已连上 DSH 引擎，助手现在可以用 browser 工具操作这个浏览器。'
}

async function send(message) {
  try {
    return await api.runtime.sendMessage(message)
  } catch (error) {
    return { ok: false, error: String(error?.message ?? error) }
  }
}

async function refresh() {
  const state = await send({ type: 'get-state' })
  if (state && state.status) render(state)
}

$('pair').addEventListener('click', async () => {
  const button = $('pair')
  button.disabled = true
  const hint = $('hint')
  hint.classList.remove('error')
  hint.textContent = '正在配对…'
  const result = await send({
    type: 'pair',
    url: $('url').value.trim(),
    code: $('code').value.trim(),
    label: $('label').value.trim(),
  })
  button.disabled = false
  if (result?.ok) {
    $('code').value = ''
    render(result.state)
    hint.textContent = '配对成功，已拿到这个安装自己的令牌。'
  } else {
    hint.classList.add('error')
    hint.textContent = result?.error ?? '配对失败'
  }
})

$('reconnect').addEventListener('click', async () => {
  const result = await send({ type: 'reconnect' })
  if (result?.state) render(result.state)
  if (result?.ok === false) $('hint').textContent = result.error
})

$('disconnect').addEventListener('click', async () => {
  const result = await send({ type: 'disconnect', forget: true })
  if (result?.state) render(result.state)
  $('hint').classList.remove('error')
  $('hint').textContent = '已断开并忘记令牌。要再连就重新生成配对码。'
})

api.runtime.onMessage.addListener((message) => {
  if (message?.type === 'state' && message.state) render(message.state)
})

refresh()
