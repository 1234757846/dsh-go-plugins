// 极简 RFC 6455 WebSocket 服务端：只做浏览器扩展需要的文本帧 + ping/pong + close。
// 不依赖任何 npm 包，因为插件目录解析不到引擎的 node_modules。
import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'
const MAX_PAYLOAD = 1024 * 1024
const OP = { CONT: 0x0, TEXT: 0x1, BINARY: 0x2, CLOSE: 0x8, PING: 0x9, PONG: 0xa }

function encodeFrame(opcode, payload) {
  const length = payload.length
  let header
  if (length < 126) {
    header = Buffer.alloc(2)
    header[1] = length
  } else if (length < 65536) {
    header = Buffer.alloc(4)
    header[1] = 126
    header.writeUInt16BE(length, 2)
  } else {
    header = Buffer.alloc(10)
    header[1] = 127
    header.writeUInt32BE(0, 2)
    header.writeUInt32BE(length, 6)
  }
  header[0] = 0x80 | opcode
  return Buffer.concat([header, payload])
}

/** 一个已握手的连接。事件：message(text)、close、error。 */
export class WsConnection extends EventEmitter {
  constructor(socket, req) {
    super()
    this.socket = socket
    this.req = req
    this.buffer = Buffer.alloc(0)
    this.fragments = []
    this.fragmentOpcode = 0
    this.closed = false
    this.lastPong = Date.now()
    this.remote = `${socket.remoteAddress ?? '?'}:${socket.remotePort ?? 0}`

    socket.setNoDelay(true)
    socket.on('data', (chunk) => this.#onData(chunk))
    socket.on('close', () => this.#finish())
    socket.on('error', (error) => {
      this.emit('error', error)
      this.#finish()
    })

    this.pinger = setInterval(() => {
      if (this.closed) return
      if (Date.now() - this.lastPong > 90_000) {
        this.terminate()
        return
      }
      this.#raw(OP.PING, Buffer.alloc(0))
    }, 30_000)
    this.pinger.unref?.()
  }

  get alive() {
    return !this.closed && !this.socket.destroyed
  }

  send(text) {
    if (!this.alive) return false
    this.#raw(OP.TEXT, Buffer.from(text, 'utf8'))
    return true
  }

  sendJSON(value) {
    return this.send(JSON.stringify(value))
  }

  close(code = 1000, reason = '') {
    if (this.closed) return
    const payload = Buffer.alloc(2 + Buffer.byteLength(reason))
    payload.writeUInt16BE(code, 0)
    payload.write(reason, 2)
    this.#raw(OP.CLOSE, payload)
    this.closed = true
    clearInterval(this.pinger)
    const socket = this.socket
    setTimeout(() => {
      if (!socket.destroyed) socket.destroy()
    }, 1500).unref?.()
    this.emit('close')
  }

  terminate() {
    this.closed = true
    clearInterval(this.pinger)
    this.socket.destroy()
    this.emit('close')
  }

  #finish() {
    if (this.closed) return
    this.closed = true
    clearInterval(this.pinger)
    this.emit('close')
  }

  #raw(opcode, payload) {
    if (this.socket.destroyed) return
    try {
      this.socket.write(encodeFrame(opcode, payload))
    } catch {
      this.terminate()
    }
  }

  #onData(chunk) {
    this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk])
    for (;;) {
      const frame = this.#parse()
      if (frame === null) return
      this.#handle(frame)
      if (this.closed) return
    }
  }

  #parse() {
    const buffer = this.buffer
    if (buffer.length < 2) return null
    const fin = (buffer[0] & 0x80) !== 0
    const rsv = buffer[0] & 0x70
    const opcode = buffer[0] & 0x0f
    const masked = (buffer[1] & 0x80) !== 0
    let length = buffer[1] & 0x7f
    let offset = 2
    if (rsv !== 0) {
      this.close(1002, 'reserved bits')
      return null
    }
    if (!masked) {
      // 客户端必须掩码；不掩码的直接断开，避免代理注入。
      this.close(1002, 'unmasked frame')
      return null
    }
    if (length === 126) {
      if (buffer.length < 4) return null
      length = buffer.readUInt16BE(2)
      offset = 4
    } else if (length === 127) {
      if (buffer.length < 10) return null
      const high = buffer.readUInt32BE(2)
      if (high !== 0) {
        this.close(1009, 'too large')
        return null
      }
      length = buffer.readUInt32BE(6)
      offset = 10
    }
    if (length > MAX_PAYLOAD) {
      this.close(1009, 'too large')
      return null
    }
    if (buffer.length < offset + 4 + length) return null
    const mask = buffer.subarray(offset, offset + 4)
    offset += 4
    const payload = Buffer.allocUnsafe(length)
    for (let i = 0; i < length; i++) payload[i] = buffer[offset + i] ^ mask[i & 3]
    this.buffer = buffer.subarray(offset + length)
    return { fin, opcode, payload }
  }

  #handle({ fin, opcode, payload }) {
    if (opcode === OP.PING) {
      this.#raw(OP.PONG, payload)
      return
    }
    if (opcode === OP.PONG) {
      this.lastPong = Date.now()
      return
    }
    if (opcode === OP.CLOSE) {
      this.close(1000, '')
      return
    }
    if (opcode === OP.CONT) {
      if (this.fragmentOpcode === 0) {
        this.close(1002, 'unexpected continuation')
        return
      }
      this.fragments.push(payload)
      if (fin) this.#deliver(this.fragmentOpcode, Buffer.concat(this.fragments))
      return
    }
    if (opcode === OP.TEXT || opcode === OP.BINARY) {
      if (!fin) {
        this.fragmentOpcode = opcode
        this.fragments = [payload]
        return
      }
      this.#deliver(opcode, payload)
      return
    }
    this.close(1002, 'unknown opcode')
  }

  #deliver(opcode, payload) {
    this.fragmentOpcode = 0
    this.fragments = []
    if (opcode !== OP.TEXT) return
    let text
    try {
      text = payload.toString('utf8')
    } catch {
      return
    }
    this.emit('message', text)
  }
}

/**
 * 把 WebSocket 挂到一个 http.Server 上。
 * @returns 关闭函数：断开所有连接并摘掉 upgrade 监听。
 */
export function attachWebSocketServer(server, { path = '/ws', onConnection } = {}) {
  const connections = new Set()

  const onUpgrade = (req, socket) => {
    let url
    try {
      url = new URL(req.url ?? '/', 'http://127.0.0.1')
    } catch {
      socket.destroy()
      return
    }
    if (url.pathname !== path) {
      socket.destroy()
      return
    }
    const key = req.headers['sec-websocket-key']
    const upgrade = String(req.headers.upgrade ?? '').toLowerCase()
    if (typeof key !== 'string' || key.length === 0 || upgrade !== 'websocket') {
      socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n')
      socket.destroy()
      return
    }
    const accept = createHash('sha1').update(key + GUID).digest('base64')
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
        'Upgrade: websocket\r\n' +
        'Connection: Upgrade\r\n' +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
    )
    const connection = new WsConnection(socket, req)
    connections.add(connection)
    connection.on('close', () => connections.delete(connection))
    connection.on('error', () => connections.delete(connection))
    try {
      onConnection?.(connection, url)
    } catch {
      connection.close(1011, 'handler failed')
    }
  }

  server.on('upgrade', onUpgrade)

  return () => {
    server.off('upgrade', onUpgrade)
    for (const connection of connections) connection.terminate()
    connections.clear()
  }
}
