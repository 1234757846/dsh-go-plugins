// 浏览器桥接服务：跑在引擎进程里，只监听 127.0.0.1，默认端口 8790。
// 扩展主动连过来（WebSocket），引擎发命令、收结果；配对码一次性，换每个安装独立令牌。
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { attachWebSocketServer } from './ws.js'
import { COMMANDS, formatResult } from './commands.js'
import { logLine, redact } from './redact.js'
import {
  addToken,
  findTokenByHash,
  loadState,
  newPairCode,
  normalizePairCode,
  revokeToken,
  saveState,
} from './store.js'

const VERSION = '1.0.0'
const PAIR_TTL_MS = 5 * 60_000
const MAX_PAIR_FAILS = 5
const RECENT_LIMIT = 24
const DEFAULT_TIMEOUT_MS = 25_000
const MAX_TIMEOUT_MS = 120_000
const MAX_BODY_BYTES = 8 * 1024

export class BrowserBridge {
  /**
   * @param {object} options
   * @param {string} options.home DSH_HOME
   * @param {string} options.downloadsDir 扩展安装包所在目录
   * @param {(line: string) => void} [options.log]
   * @param {() => void} [options.onChange]
   */
  constructor({ home, downloadsDir, log, onChange }) {
    this.home = home
    this.downloadsDir = downloadsDir
    this.log = log ?? (() => {})
    this.onChange = onChange ?? (() => {})
    this.state = loadState(home)
    this.server = null
    this.detachWs = null
    this.connections = new Map()
    this.pending = new Map()
    this.pairing = null
    this.pairFails = []
    this.recent = []
    this.dialogs = []
    this.lastError = ''
    this.seq = 0
    this.startedAt = 0
  }

  get enabled() {
    return this.state.enabled
  }

  get port() {
    return this.state.port
  }

  get running() {
    return this.server !== null
  }

  get url() {
    return `http://127.0.0.1:${this.state.port}`
  }

  note(level, message) {
    const line = logLine(level, message)
    this.recent.unshift(line)
    if (this.recent.length > RECENT_LIMIT) this.recent.length = RECENT_LIMIT
    this.log(line)
  }

  /** 引擎启动时调用：上次是开启状态就自动监听。 */
  async boot() {
    if (this.state.enabled) {
      try {
        await this.start()
      } catch (error) {
        this.lastError = String(error?.message ?? error)
        this.note('err', `自动监听失败：${this.lastError}`)
      }
    }
  }

  async start() {
    if (this.server !== null) return
    const server = http.createServer((req, res) => {
      this.#handleHttp(req, res).catch((error) => {
        this.#json(res, 500, { ok: false, error: String(error?.message ?? error) })
      })
    })
    server.on('clientError', (_error, socket) => socket.destroy())
    this.detachWs = attachWebSocketServer(server, {
      path: '/ws',
      onConnection: (connection, url) => this.#onConnection(connection, url),
    })
    await new Promise((resolve, reject) => {
      const onError = (error) => {
        server.off('listening', onListening)
        reject(error)
      }
      const onListening = () => {
        server.off('error', onError)
        resolve()
      }
      server.once('error', onError)
      server.once('listening', onListening)
      server.listen(this.state.port, '127.0.0.1')
    })
    server.on('error', (error) => {
      this.lastError = String(error?.message ?? error)
      this.note('err', `监听出错：${this.lastError}`)
      this.onChange()
    })
    this.server = server
    this.startedAt = Date.now()
    this.lastError = ''
    this.note('ok', `桥接已开启，监听 127.0.0.1:${this.state.port}`)
    this.onChange()
  }

  async stop(reason = '用户关闭') {
    for (const [id, entry] of this.connections) {
      entry.connection.close(1001, reason)
      this.connections.delete(id)
    }
    for (const [id, entry] of this.pending) {
      clearTimeout(entry.timer)
      entry.reject(new Error('桥接已关闭'))
      this.pending.delete(id)
    }
    if (this.detachWs !== null) {
      this.detachWs()
      this.detachWs = null
    }
    const server = this.server
    this.server = null
    if (server !== null) {
      await new Promise((resolve) => server.close(() => resolve()))
    }
    this.note('info', `桥接已关闭（${reason}）`)
    this.onChange()
  }

  async setEnabled(enabled, reason) {
    this.state.enabled = enabled
    saveState(this.home, this.state)
    if (enabled) await this.start()
    else await this.stop(reason ?? '面板关闭')
    return this.status()
  }

  async setPort(port) {
    const next = Number(port)
    if (!Number.isInteger(next) || next < 1024 || next > 65535) throw new Error('端口需要在 1024–65535 之间')
    if (next === this.state.port) return this.status()
    const wasRunning = this.running
    if (wasRunning) await this.stop('切换端口')
    this.state.port = next
    saveState(this.home, this.state)
    if (wasRunning && this.state.enabled) await this.start()
    return this.status()
  }

  /** 生成一次性配对码；重复调用会作废旧码。 */
  createPairingCode() {
    const code = newPairCode()
    this.pairing = { code, expiresAt: Date.now() + PAIR_TTL_MS, attempts: 0 }
    this.note('info', '生成了新的配对码')
    this.onChange()
    return { code, expiresAt: this.pairing.expiresAt }
  }

  clearPairingCode() {
    this.pairing = null
    this.onChange()
  }

  pairingInfo() {
    if (this.pairing === null) return null
    if (Date.now() > this.pairing.expiresAt) {
      this.pairing = null
      return null
    }
    return { code: this.pairing.code, expiresAt: this.pairing.expiresAt, expiresInSec: Math.round((this.pairing.expiresAt - Date.now()) / 1000) }
  }

  revoke(id) {
    const ok = revokeToken(this.state, id)
    if (!ok) return false
    saveState(this.home, this.state)
    for (const [installId, entry] of this.connections) {
      if (entry.tokenId === id) {
        entry.connection.close(4003, 'token revoked')
        this.connections.delete(installId)
      }
    }
    this.note('info', `已吊销令牌 ${id}`)
    this.onChange()
    return true
  }

  installs() {
    return this.state.tokens.map((entry) => {
      const live = [...this.connections.values()].find((item) => item.tokenId === entry.id)
      return {
        id: entry.id,
        label: entry.label,
        browser: entry.browser,
        createdAt: entry.createdAt,
        lastSeenAt: entry.lastSeenAt,
        revoked: entry.revokedAt !== 0,
        connected: live !== undefined,
        tab: live?.tab ?? null,
      }
    })
  }

  status() {
    const pairing = this.pairingInfo()
    return {
      version: VERSION,
      enabled: this.state.enabled,
      running: this.running,
      port: this.state.port,
      url: this.url,
      error: this.lastError,
      pairing,
      installs: this.installs(),
      connected: [...this.connections.values()].filter((entry) => entry.connection.alive).length,
      recent: this.recent.slice(),
      dialogs: this.dialogs.slice(0, 5),
      startedAt: this.startedAt,
    }
  }

  /** 找一条可用的连接；多个安装时优先最近活跃的。 */
  #pick(installId) {
    if (installId !== undefined && installId !== null && installId !== '') {
      const entry = this.connections.get(String(installId))
      if (entry?.connection.alive) return entry
      throw new Error(`安装 ${installId} 不在线`)
    }
    const live = [...this.connections.values()].filter((entry) => entry.connection.alive)
    if (live.length === 0) throw new Error('没有浏览器连着桥接：先在浏览器扩展里填配对码连接')
    live.sort((a, b) => b.seenAt - a.seenAt)
    return live[0]
  }

  /**
   * 发一条命令并等结果。
   * @param {string} cmd
   * @param {Record<string, unknown>} params
   * @param {{ installId?: string, timeoutMs?: number, signal?: AbortSignal }} [options]
   */
  async call(cmd, params = {}, options = {}) {
    if (COMMANDS[cmd] === undefined) throw new Error(`未知命令 ${cmd}`)
    if (!this.running) throw new Error('桥接没开：在面板点「开启桥接」，或用 browser 工具的 enable')
    const entry = this.#pick(options.installId)
    const timeoutMs = Math.min(Math.max(Number(options.timeoutMs) || DEFAULT_TIMEOUT_MS, 1_000), MAX_TIMEOUT_MS)
    const id = `c${++this.seq}`
    const payload = { type: 'cmd', id, cmd, params }
    const result = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        entry.connection.sendJSON({ type: 'cancel', id })
        reject(new Error(`等浏览器回应超时（${Math.round(timeoutMs / 1000)} 秒）`))
      }, timeoutMs)
      timer.unref?.()
      const onAbort = () => {
        clearTimeout(timer)
        this.pending.delete(id)
        entry.connection.sendJSON({ type: 'cancel', id })
        reject(new Error('已取消'))
      }
      options.signal?.addEventListener('abort', onAbort, { once: true })
      this.pending.set(id, {
        resolve: (value) => {
          options.signal?.removeEventListener('abort', onAbort)
          resolve(value)
        },
        reject,
        timer,
        cmd,
        tokenId: entry.tokenId,
      })
      if (!entry.connection.sendJSON(payload)) {
        clearTimeout(timer)
        this.pending.delete(id)
        reject(new Error('连接已断开'))
      }
    })
    this.note('info', `${cmd}${params?.ref ? ` ${params.ref}` : ''} → ok`)
    return result
  }

  /** 执行命令并返回排好版的文字（工具与面板共用）。 */
  async run(cmd, params = {}, options = {}) {
    const data = await this.call(cmd, params, options)
    return { data, text: formatResult(cmd, data) }
  }

  #json(res, status, body, headers = {}) {
    const text = JSON.stringify(body)
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'content-length': Buffer.byteLength(text),
      ...headers,
    })
    res.end(text)
  }

  async #handleHttp(req, res) {
    const url = new URL(req.url ?? '/', `http://127.0.0.1:${this.state.port}`)
    if (req.method === 'GET' && url.pathname === '/health') {
      this.#json(res, 200, { ok: true, app: 'dsh-go-browser-bridge', version: VERSION, enabled: this.state.enabled, installs: this.connections.size })
      return
    }
    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/install')) {
      const html = this.#installPage()
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
      res.end(html)
      return
    }
    if (req.method === 'GET' && url.pathname.startsWith('/downloads/')) {
      this.#serveDownload(url.pathname.slice('/downloads/'.length), res)
      return
    }
    if (req.method === 'POST' && url.pathname === '/pair') {
      const body = await readJson(req)
      const outcome = this.pair(body)
      this.#json(res, outcome.status, outcome.body)
      return
    }
    this.#json(res, 404, { ok: false, error: 'not found' })
  }

  #installPage() {
    const files = this.#artifacts()
    const rows = files.map((file) => `<li><a href="/downloads/${encodeURIComponent(file.name)}">${file.name}</a> <small>${Math.round(file.size / 1024)} KB</small></li>`).join('')
    const status = this.running ? `桥接运行中 · 端口 ${this.state.port}` : '桥接未开启'
    return `<!doctype html><html lang="zh"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>DSH Go 浏览器桥接</title>
<style>body{font:15px/1.6 system-ui,sans-serif;margin:24px;max-width:640px;color:#1d2129;background:#f7f8fa}h1{font-size:20px}code{background:#eceef2;padding:1px 5px;border-radius:4px}li{margin:6px 0}a{color:#0b6bcb}</style>
<h1>DSH Go 浏览器桥接</h1>
<p>${status}。装好扩展后，在扩展弹窗里填 <code>http://127.0.0.1:${this.state.port}</code> 和 DSH 面板里的一次性配对码。</p>
<h2>扩展安装包</h2>
<ul>${rows || '<li>还没打包：在插件目录运行 <code>node extension/build.mjs</code></li>'}</ul>
<p><small>Firefox 用 .xpi；Chromium 系（Chrome/Edge/Kiwi）用 .zip 解压后「加载已解压的扩展程序」，或装 .crx。</small></p>
</html>`
  }

  #artifacts() {
    try {
      return fs
        .readdirSync(this.downloadsDir)
        .filter((name) => /\.(xpi|crx|zip)$/.test(name))
        .map((name) => {
          const stat = fs.statSync(path.join(this.downloadsDir, name))
          return { name, size: stat.size, mtime: stat.mtimeMs }
        })
        .sort((a, b) => b.mtime - a.mtime)
    } catch {
      return []
    }
  }

  #serveDownload(name, res) {
    if (!/^[A-Za-z0-9._-]+\.(xpi|crx|zip)$/.test(name)) {
      this.#json(res, 400, { ok: false, error: 'bad name' })
      return
    }
    const file = path.join(this.downloadsDir, name)
    let stat
    try {
      stat = fs.statSync(file)
    } catch {
      this.#json(res, 404, { ok: false, error: 'not found' })
      return
    }
    const type = name.endsWith('.xpi') ? 'application/x-xpinstall' : name.endsWith('.crx') ? 'application/x-chrome-extension' : 'application/zip'
    res.writeHead(200, {
      'content-type': type,
      'content-length': stat.size,
      'content-disposition': `attachment; filename="${name}"`,
      'cache-control': 'no-store',
    })
    fs.createReadStream(file).pipe(res)
  }

  /** 一次性配对码 → 每个安装独立令牌。 */
  pair(body) {
    const now = Date.now()
    this.pairFails = this.pairFails.filter((at) => now - at < 10 * 60_000)
    if (this.pairFails.length >= MAX_PAIR_FAILS) {
      return { status: 429, body: { ok: false, error: '配对尝试过多，过几分钟再试' } }
    }
    const code = normalizePairCode(body?.code)
    if (this.pairing === null || now > this.pairing.expiresAt) {
      this.pairing = null
      this.pairFails.push(now)
      return { status: 400, body: { ok: false, error: '配对码已失效，请在 DSH 面板重新生成' } }
    }
    if (code !== normalizePairCode(this.pairing.code)) {
      this.pairing.attempts += 1
      this.pairFails.push(now)
      if (this.pairing.attempts >= 3) {
        this.pairing = null
        this.onChange()
        return { status: 400, body: { ok: false, error: '配对码错误次数过多，已作废，请重新生成' } }
      }
      return { status: 400, body: { ok: false, error: '配对码不对，再核对一下' } }
    }
    // 一次性：换到令牌就作废。
    this.pairing = null
    const install = body?.install ?? {}
    const { token, record } = addToken(this.state, {
      label: install.label,
      browser: install.browser,
    })
    saveState(this.home, this.state)
    this.note('ok', `新安装已配对：${record.label}（${record.id}）`)
    this.onChange()
    return { status: 200, body: { ok: true, token, install: { id: record.id, label: record.label, browser: record.browser }, ws: '/ws', version: VERSION } }
  }

  #onConnection(connection, url) {
    const authTimer = setTimeout(() => {
      if (!connection.authed) connection.close(4008, 'auth timeout')
    }, 8_000)
    authTimer.unref?.()

    connection.on('message', (text) => {
      let message
      try {
        message = JSON.parse(text)
      } catch {
        return
      }
      if (message === null || typeof message !== 'object') return
      if (message.type === 'auth') {
        if (connection.authed) return
        const record = findTokenByHash(this.state, message.token)
        if (record === undefined) {
          this.note('warn', `拒绝了一个令牌（${connection.remote}）`)
          connection.close(4003, 'bad token')
          return
        }
        clearTimeout(authTimer)
        connection.authed = true
        const installId = record.id
        connection.installId = installId
        const previous = this.connections.get(installId)
        if (previous !== undefined && previous.connection !== connection) previous.connection.close(4001, 'replaced')
        this.connections.set(installId, {
          connection,
          tokenId: installId,
          install: message.install ?? {},
          seenAt: Date.now(),
          tab: message.tab ?? null,
        })
        record.lastSeenAt = Date.now()
        saveState(this.home, this.state)
        connection.sendJSON({
          type: 'ready',
          installId,
          version: VERSION,
          commands: Object.keys(COMMANDS),
        })
        this.note('ok', `浏览器已连接：${record.label}`)
        this.onChange()
        return
      }
      if (!connection.authed) return
      const entry = this.connections.get(connection.installId ?? '') ?? [...this.connections.values()].find((item) => item.connection === connection)
      if (entry !== undefined) {
        entry.seenAt = Date.now()
        if (message.tab !== undefined) entry.tab = message.tab
      }
      if (message.type === 'result') {
        const pending = this.pending.get(message.id)
        if (pending === undefined) return
        clearTimeout(pending.timer)
        this.pending.delete(message.id)
        if (message.ok === false) {
          pending.reject(new Error(redact(String(message.error ?? '浏览器执行失败'))))
        } else {
          pending.resolve(message.data)
        }
        return
      }
      if (message.type === 'event') {
        if (message.name === 'dialog') {
          const dialog = { ...message.data, at: Date.now() }
          this.dialogs.unshift(dialog)
          if (this.dialogs.length > 10) this.dialogs.length = 10
          this.note('warn', `页面弹窗：${dialog.type}「${String(dialog.message ?? '').slice(0, 60)}」`)
        } else if (message.name === 'tab') {
          if (entry !== undefined) entry.tab = message.data
        }
        this.onChange()
        return
      }
      if (message.type === 'ping') connection.sendJSON({ type: 'pong' })
    })

    connection.on('close', () => {
      clearTimeout(authTimer)
      for (const [installId, entry] of this.connections) {
        if (entry.connection !== connection) continue
        this.connections.delete(installId)
        this.note('info', `浏览器断开：${entry.install?.label ?? installId}`)
        this.onChange()
      }
    })
  }
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > MAX_BODY_BYTES) {
        reject(new Error('body too large'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (chunks.length === 0) {
        resolve({})
        return
      }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')))
      } catch {
        reject(new Error('bad json'))
      }
    })
    req.on('error', reject)
  })
}

export { VERSION }
