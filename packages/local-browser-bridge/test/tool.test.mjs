import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { BrowserBridge } from '../lib/bridge.js'
import { registerBrowserTool } from '../lib/tool.js'

const log = (step) => console.log(`[step] ${step}`)

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'bb-tool-'))
const bridge = new BrowserBridge({ home, downloadsDir: path.join(import.meta.dirname, '..', 'release') })
await bridge.setPort(18791)
await bridge.setEnabled(true)
log('bridge up')

let definition = null
let approvalOutcome = 'allowed-once'
let approvalCalls = 0
const fakeCtx = {
  tools: { register: (value) => (definition = value) },
  get: (name) =>
    name === 'approval'
      ? {
          request: async () => {
            approvalCalls += 1
            return approvalOutcome
          },
        }
      : undefined,
}
registerBrowserTool(fakeCtx, bridge, { home })
assert.equal(definition.name, 'browser')
assert.equal(definition.parameters.required[0], 'action')
log('tool registered')

const exec = { agent: { session: {} }, callId: 'c1' }

await bridge.setEnabled(false)
const off = await definition.execute({ action: 'status' }, exec)
assert.match(off.text, /已关闭/)
log('status when off')

const on = await definition.execute({ action: 'enable' }, exec)
assert.match(on.text, /已开启/)
assert.equal(bridge.running, true)
log('enable')

const pair = await definition.execute({ action: 'pair' }, exec)
const code = pair.data.code
assert.match(code, /^[A-Z2-9]{4}-[A-Z2-9]{4}$/)
log('pair code')

const token = await pairWith(code)
log('paired')

const socket = new WebSocket('ws://127.0.0.1:18791/ws')
socket.addEventListener('message', (event) => {
  const frame = JSON.parse(event.data)
  if (frame.type !== 'cmd') return
  socket.send(JSON.stringify({ type: 'result', id: frame.id, ok: true, data: replyFor(frame) }))
})
await new Promise((resolve) => socket.addEventListener('open', resolve))
socket.send(JSON.stringify({ type: 'auth', token, install: { browser: 'chromium', label: '测试 Chromium' } }))
await new Promise((resolve) => setTimeout(resolve, 200))
log('extension connected')

const snap = await definition.execute({ action: 'snapshot' }, exec)
assert.match(snap.text, /e1 button 「搜索」/)
assert.equal(snap.data.title, '首页')
assert.equal(approvalCalls, 0)
log('snapshot')

const click = await definition.execute({ action: 'click', ref: 'e1' }, exec)
assert.match(click.text, /click ok/)
assert.equal(approvalCalls, 1)
log('click approved')

approvalOutcome = 'rejected'
await assert.rejects(() => definition.execute({ action: 'fill', ref: 'e1', text: 'hi' }, exec), /没有批准/)
approvalOutcome = 'allowed-once'
log('rejected fill')

const shot = await definition.execute({ action: 'screenshot' }, exec)
assert.ok(fs.existsSync(shot.data.path))
assert.equal(fs.readFileSync(shot.data.path, 'utf8'), 'fake-png')
log('screenshot')

const search = await definition.execute({ action: 'search', text: 'node 教程', engine: 'bing' }, exec)
assert.match(search.text, /搜索「node 教程」（bing）/)
assert.match(search.text, /Node\.js 官网/)
assert.equal(search.data.results.some((item) => item.url.includes('bing.com')), false)
assert.equal(search.data.results.length, 2)
log('search')

const installs = await definition.execute({ action: 'installs' }, exec)
assert.match(installs.text, /测试 Chromium/)
const id = installs.data.installs[0].id
const revoked = await definition.execute({ action: 'revoke', tokenId: id }, exec)
assert.match(revoked.text, /已吊销/)
log('revoke')

await assert.rejects(() => definition.execute({ action: 'nope' }, exec), /action 必须是/)
log('bad action')

await bridge.setEnabled(false)
socket.close()
fs.rmSync(home, { recursive: true, force: true })
console.log('tool ok')
process.exit(0)

function replyFor(frame) {
  switch (frame.cmd) {
    case 'open':
      return { tabId: 42, url: frame.params.url, detail: 'opened' }
    case 'links':
      return {
        items: [
          { text: '必应', href: 'https://www.bing.com/search?q=x' },
          { text: 'Node.js 官网', href: 'https://nodejs.org/zh-cn' },
          { text: 'MDN Web Docs', href: 'https://developer.mozilla.org/zh-CN/' },
        ],
      }
    case 'read':
      return { title: '搜索结果', url: 'https://www.bing.com/search?q=x', text: '这里是搜索结果正文。', truncated: false, length: 10 }
    case 'screenshot':
      return { data: Buffer.from('fake-png').toString('base64'), mimeType: 'image/png', width: 720, height: 1560 }
    case 'snapshot':
      return { title: '首页', url: 'https://example.com/', elements: [{ ref: 'e1', role: 'button', name: '搜索' }], truncated: false }
    default:
      return { detail: `${frame.cmd} ok` }
  }
}

async function pairWith(code) {
  const response = await fetch('http://127.0.0.1:18791/pair', {
    method: 'POST',
    body: JSON.stringify({ code, install: { browser: 'chromium', label: '测试 Chromium' } }),
  })
  const body = await response.json()
  assert.equal(body.ok, true)
  return body.token
}
