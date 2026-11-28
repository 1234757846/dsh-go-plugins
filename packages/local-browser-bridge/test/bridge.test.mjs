import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { BrowserBridge } from '../lib/bridge.js'
import { formatResult } from '../lib/commands.js'
import { redact } from '../lib/redact.js'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'bb-test-'))
const releaseDir = path.join(import.meta.dirname, '..', 'release')
const bridge = new BrowserBridge({ home, downloadsDir: releaseDir })
await bridge.setPort(18790)
await bridge.setEnabled(true)

assert.equal(bridge.running, true)
const health = await (await fetch('http://127.0.0.1:18790/health')).json()
assert.equal(health.ok, true)

// 面板页与安装包
const page = await (await fetch('http://127.0.0.1:18790/install')).text()
assert.match(page, /浏览器桥接/)
const xpi = await fetch('http://127.0.0.1:18790/downloads/browser-bridge-firefox.xpi')
assert.equal(xpi.status, 200)
assert.ok((await xpi.arrayBuffer()).byteLength > 10_000)

// 配对：错误码 → 一次性 → 第二次作废
const wrong = await (await fetch('http://127.0.0.1:18790/pair', { method: 'POST', body: JSON.stringify({ code: 'AAAA-AAAA' }) })).json()
assert.equal(wrong.ok, false)
const { code } = bridge.createPairingCode()
const paired = await (
  await fetch('http://127.0.0.1:18790/pair', {
    method: 'POST',
    body: JSON.stringify({ code, install: { browser: 'firefox', label: '测试 Firefox' } }),
  })
).json()
assert.equal(paired.ok, true)
assert.match(paired.token, /^bb_[a-f0-9]{48}$/)
const replay = await (await fetch('http://127.0.0.1:18790/pair', { method: 'POST', body: JSON.stringify({ code }) })).json()
assert.equal(replay.ok, false)

// 错误令牌会被拒绝
const badSocket = new WebSocket('ws://127.0.0.1:18790/ws')
const badClosed = new Promise((resolve) => badSocket.addEventListener('close', (event) => resolve(event.code)))
badSocket.addEventListener('open', () => badSocket.send(JSON.stringify({ type: 'auth', token: 'bb_wrong' })))
assert.equal(await badClosed, 4003)

// 正确令牌：ready，然后应答命令
const socket = new WebSocket('ws://127.0.0.1:18790/ws')
const frames = []
socket.addEventListener('message', (event) => {
  const frame = JSON.parse(event.data)
  frames.push(frame)
  if (frame.type === 'cmd' && frame.cmd !== 'click') {
    const reply = { type: 'result', id: frame.id, ok: true, data: replyFor(frame) }
    socket.send(JSON.stringify(reply))
  }
})
await new Promise((resolve) => socket.addEventListener('open', resolve))
socket.send(JSON.stringify({ type: 'auth', token: paired.token, install: { browser: 'firefox', label: '测试 Firefox' } }))
await until(() => frames.some((frame) => frame.type === 'ready'))

assert.equal(bridge.status().connected, 1)
assert.equal(bridge.status().installs[0].connected, true)

const snap = await bridge.run('snapshot', { limit: 20 })
assert.equal(snap.data.elements.length, 2)
assert.match(snap.text, /e1 button 「登录」/)
assert.match(snap.text, /e2 textbox 「邮箱」/)
assert.match(snap.text, /弹窗：confirm/)

const read = await bridge.run('read', { maxChars: 100 })
assert.match(read.text, /正文/)
const links = await bridge.run('links', {})
assert.match(links.text, /帮助 → https:\/\/example\.com\/help/)

// 超时
await assert.rejects(() => bridge.call('click', { ref: 'e1' }, { timeoutMs: 800 }), /超时/)

// 吊销：连接断开，再连也进不来
assert.equal(bridge.revoke(bridge.status().installs[0].id), true)
await until(() => bridge.status().connected === 0, 3000)
const afterRevoke = new WebSocket('ws://127.0.0.1:18790/ws')
const revokedClosed = new Promise((resolve) => afterRevoke.addEventListener('close', (event) => resolve(event.code)))
afterRevoke.addEventListener('open', () => afterRevoke.send(JSON.stringify({ type: 'auth', token: paired.token })))
assert.equal(await revokedClosed, 4003)

// 关闭后端口释放
await bridge.setEnabled(false)
assert.equal(bridge.running, false)

// 脱敏
assert.equal(redact('token=abc123secret').includes('abc123secret'), false)
assert.equal(redact('Authorization: Bearer abcdefghijklmnop').includes('abcdefghijklmnop'), false)
assert.match(redact('联系 a@b.com', { level: 'log' }), /已脱敏·邮箱/)
assert.equal(formatResult('snapshot', { title: 't', url: 'u', elements: [] }).includes('没有可交互元素'), true)

fs.rmSync(home, { recursive: true, force: true })
console.log('bridge ok')

function replyFor(frame) {
  switch (frame.cmd) {
    case 'snapshot':
      return {
        title: '登录页',
        url: 'https://example.com/login',
        dialog: { type: 'confirm', message: '要离开吗？' },
        elements: [
          { ref: 'e1', role: 'button', name: '登录' },
          { ref: 'e2', role: 'textbox', name: '邮箱', value: 'a@b.com' },
        ],
        truncated: false,
      }
    case 'read':
      return { title: '登录页', url: 'https://example.com/login', text: '正文内容', truncated: false, length: 4 }
    case 'links':
      return { items: [{ ref: 'e3', text: '帮助', href: 'https://example.com/help' }] }
    default:
      return { detail: 'ok' }
  }
}

function until(predicate, timeoutMs = 2000) {
  const started = Date.now()
  return new Promise((resolve, reject) => {
    const tick = () => {
      if (predicate()) return resolve()
      if (Date.now() - started > timeoutMs) return reject(new Error('timeout'))
      setTimeout(tick, 20)
    }
    tick()
  })
}
