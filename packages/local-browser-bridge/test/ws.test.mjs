import assert from 'node:assert/strict'
import http from 'node:http'
import { attachWebSocketServer } from '../lib/ws.js'

const server = http.createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'application/json' })
  res.end(JSON.stringify({ ok: true }))
})
const seen = []
let connection = null
const detach = attachWebSocketServer(server, {
  path: '/ws',
  onConnection: (conn) => {
    connection = conn
    conn.on('message', (text) => {
      seen.push(text)
      conn.send(JSON.stringify({ echo: text, at: Date.now() }))
    })
  },
})
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const { port } = server.address()

// 1) 普通 HTTP 仍然可用
const health = await fetch(`http://127.0.0.1:${port}/`)
assert.equal((await health.json()).ok, true)

// 2) WebSocket 握手 + 收发
const socket = new WebSocket(`ws://127.0.0.1:${port}/ws`)
const messages = []
socket.addEventListener('message', (event) => messages.push(JSON.parse(event.data)))
await new Promise((resolve, reject) => {
  socket.addEventListener('open', resolve, { once: true })
  socket.addEventListener('error', reject, { once: true })
})
assert.equal(typeof connection?.send, 'function')
socket.send('你好 bridge')
socket.send(JSON.stringify({ type: 'hello', n: 1 }))
await new Promise((resolve) => setTimeout(resolve, 150))
assert.equal(messages.length, 2)
assert.equal(messages[0].echo, '你好 bridge')
assert.equal(messages[1].echo, '{"type":"hello","n":1}')

// 3) 大帧（> 64 KiB，走 64 位长度分支）
const big = 'x'.repeat(70_000)
socket.send(big)
await new Promise((resolve) => setTimeout(resolve, 250))
assert.equal(messages.at(-1).echo.length, big.length)

// 4) 服务端关闭后连接状态正确
connection.close(1000, 'bye')
await new Promise((resolve) => setTimeout(resolve, 200))
assert.equal(connection.alive, false)

detach()
server.close()
console.log('ws ok', seen.length, 'messages')
