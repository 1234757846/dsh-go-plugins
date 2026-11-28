// browser 工具：模型驱动手机浏览器的唯一入口。
// 桥接管理类动作（status/enable/disable/pair/installs/revoke）不需要审批；
// 会改页面或碰凭据的动作先走原生审批。
import fs from 'node:fs'
import path from 'node:path'
import { ACTIONS, formatResult, isSensitive, reasonFor } from './commands.js'
import { dataDir } from './store.js'

const ACTIONS_WITHOUT_BRIDGE = new Set(['status', 'enable', 'disable', 'pair', 'installs', 'revoke'])

const DESCRIPTION = [
  'Drive the phone browser through the DSH Go browser bridge (Firefox or a Chromium build that allows extensions).',
  'To search the web, use action "search" with text="<query>" and engine bing|baidu|google|duckduckgo: it opens a new tab, waits for load, and returns the top results plus page text.',
  'Start with action "status"; if the bridge is off, action "enable".',
  'Then action "snapshot": it returns only interactive elements, each with an aria-ref such as e7 — click/fill/select by that ref. Read page prose with "read" and URLs with "links".',
  'Sensitive actions (click, fill, select, key, navigate, dialog, cookies) ask the user for native approval; if approval is denied, stop and explain instead of retrying another way.',
  '"cookies" returns metadata only — values never leave the browser. Use "wait" instead of guessing that a page finished loading.',
  'The extension must already be installed and paired in the browser; "pair" gives a one-time code to type into the extension.',
].join(' ')

function parameters() {
  const props = {
    action: {
      type: 'string',
      enum: ACTIONS,
      description:
        'search | status | enable | disable | pair | installs | revoke | open | tab.info | tabs | tab.select | snapshot | read | links | screenshot | click | fill | select | key | scroll | wait | back | forward | reload | navigate | dialog | cookies',
    },
    ref: { type: 'string', description: 'aria-ref from snapshot, e.g. "e7"' },
    text: { type: 'string', description: 'fill: text to type; wait: text to look for' },
    value: { type: 'string', description: 'select: option value or label' },
    label: { type: 'string', description: 'select: option label when value is unknown' },
    key: { type: 'string', description: 'key: "Enter", "Tab", "Escape", "Control+a"' },
    url: { type: 'string', description: 'navigate: http(s) URL; cookies: scope URL' },
    tabId: { type: 'integer', description: 'target tab id from tabs' },
    installId: { type: 'string', description: 'when several browsers are paired, pick one from installs' },
    engine: { type: 'string', enum: ['bing', 'baidu', 'google', 'duckduckgo'], description: 'search: which engine (default bing)' },
    for: { type: 'string', enum: ['element', 'text', 'url', 'gone', 'ready'], description: 'wait: condition kind' },
    timeoutMs: { type: 'integer', description: 'wait: max wait in ms (default 10000)' },
    maxChars: { type: 'integer', description: 'read: max characters (default 6000)' },
    limit: { type: 'integer', description: 'snapshot/links/tabs: max items' },
    offset: { type: 'integer', description: 'snapshot: skip the first N elements' },
    direction: { type: 'string', enum: ['up', 'down'], description: 'scroll direction' },
    op: { type: 'string', enum: ['list', 'accept', 'dismiss', 'policy'], description: 'dialog: list pending dialogs, accept/dismiss, or set policy' },
    policy: { type: 'string', enum: ['accept', 'dismiss'], description: 'dialog policy for future page dialogs' },
    submit: { type: 'boolean', description: 'fill: press Enter after typing' },
    multiple: { type: 'boolean', description: 'select: choose several options' },
    tokenId: { type: 'string', description: 'revoke: token id from installs' },
  }
  return { type: 'object', additionalProperties: false, required: ['action'], properties: props }
}

const OUTPUT = {
  schema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      action: { type: 'string', required: true },
      text: { type: 'string', required: true },
      data: {},
    },
  },
  render: (_args, value) => [{ type: 'text', text: value.text }],
  presentationMeta: (args, value) => {
    try {
      const view = cardFor(args, value)
      if (view === undefined) return {}
      const text = JSON.stringify(view)
      return text.length < 7800 ? { 'dsh-go/view': view } : {}
    } catch {
      return {}
    }
  },
}

function cardFor(args, value) {
  if (args?.action === 'snapshot' && Array.isArray(value?.data?.elements)) {
    const items = value.data.elements.slice(0, 12).map((element) => ({
      title: `${element.ref} ${element.name || element.role || '元素'}`,
      subtitle: [element.role, element.value ? `= ${String(element.value).slice(0, 40)}` : '', element.href ? String(element.href).slice(0, 60) : '']
        .filter(Boolean)
        .join(' · '),
      icon: 'link',
    }))
    return {
      type: 'stack',
      title: value.data.title ? String(value.data.title).slice(0, 60) : '页面快照',
      children: [
        { type: 'text', text: String(value.data.url ?? '').slice(0, 120), tone: 'muted' },
        { type: 'list', items: items.length > 0 ? items : [{ title: '没有可交互元素' }] },
      ],
    }
  }
  if (args?.action === 'status') {
    const data = value?.data ?? {}
    return {
      type: 'stack',
      title: '浏览器桥接',
      children: [
        { type: 'metric', label: '状态', value: data.running ? '运行中' : '已关闭', tone: data.running ? 'good' : 'warn' },
        { type: 'metric', label: '已连接', value: String(data.connected ?? 0) },
        { type: 'metric', label: '端口', value: String(data.port ?? 8790) },
      ],
    }
  }
  return undefined
}

function presentCall(args) {
  const ref = args.ref ? ` ${args.ref}` : ''
  const kind = ['click', 'fill', 'select', 'key', 'navigate', 'dialog', 'cookies'].includes(args.action) ? 'execute' : 'read'
  return {
    card: 'generic',
    title: `browser · ${args.action}${ref}`,
    kind,
    rawInput: args.ref ?? args.url ?? args.text ?? args.action,
  }
}

function presentResult(_args, result) {
  return { card: 'generic', content: [{ type: 'text', text: String(result.text ?? '') }] }
}

/**
 * 把工具参数翻成桥接命令与参数。
 * @param {Record<string, any>} args
 */
function toCommand(args) {
  switch (args.action) {
    case 'tab.info':
    case 'tabs':
    case 'tab.select':
    case 'snapshot':
    case 'read':
    case 'links':
    case 'screenshot':
    case 'click':
    case 'fill':
    case 'select':
    case 'key':
    case 'scroll':
    case 'wait':
    case 'back':
    case 'forward':
    case 'reload':
    case 'navigate':
    case 'open':
    case 'dialog':
    case 'cookies':
      return { cmd: args.action, params: commandParams(args) }
    default:
      throw new Error(`动作 ${args.action} 不走浏览器`)
  }
}

function commandParams(args) {
  const params = {}
  for (const key of ['ref', 'text', 'value', 'label', 'key', 'url', 'op', 'policy', 'for', 'direction']) {
    if (args[key] !== undefined) params[key] = args[key]
  }
  if (args.tabId !== undefined) params.tabId = args.tabId
  if (args.timeoutMs !== undefined) params.timeoutMs = args.timeoutMs
  if (args.maxChars !== undefined) params.maxChars = args.maxChars
  if (args.limit !== undefined) params.limit = args.limit
  if (args.offset !== undefined) params.offset = args.offset
  if (args.submit !== undefined) params.submit = args.submit
  if (args.multiple !== undefined) params.multiple = args.multiple
  return params
}

/**
 * 注册 `browser` 工具。
 * @param {any} ctx cordis 上下文
 * @param {import('./bridge.js').BrowserBridge} bridge
 * @param {{ home: string }} options
 */
export function registerBrowserTool(ctx, bridge, { home }) {
  // 手写 ToolDefinition，不依赖 @deepseek-ai/dsh-tools（插件目录解析不到引擎的 node_modules）。
  const tool = {
    name: 'browser',
    description: DESCRIPTION,
    parameters: parameters(),
    output: OUTPUT,
    presentCall,
    presentResult,
    timeoutMs: 150_000,
    async execute(rawArgs, exec) {
      const args = normalizeArgs(rawArgs)
      if (ACTIONS_WITHOUT_BRIDGE.has(args.action)) {
        return await manage(args, bridge, { home, exec })
      }
      if (args.action === 'search') {
        return await searchWeb(args, bridge)
      }
      const { cmd, params } = toCommand(args)
      if (isSensitive(cmd, params)) {
        const approval = ctx.get('approval')
        if (approval === undefined) throw new Error('这次操作需要用户确认，但当前没有可用的审批通道，已拒绝执行')
        if (exec.agent === undefined) throw new Error('浏览器操作需要在对话回合里执行，才能请求用户确认')
        const reason = reasonFor(cmd, params)
        const outcome = await approval.request({
          agent: exec.agent,
          toolName: 'browser',
          callId: exec.callId,
          reason,
          displayReason: reason,
          ...exec.signal ? { signal: exec.signal } : {},
        })
        if (outcome !== 'allowed-once') throw new Error('用户没有批准这次浏览器操作，已停止；不要换别的办法绕过。')
      }
      const data = await bridge.call(cmd, params, {
        installId: args.installId,
        timeoutMs: args.timeoutMs ?? (cmd === 'wait' ? 60_000 : undefined),
        signal: exec.signal,
      })
      if (cmd === 'screenshot') return await saveScreenshot(data, home)
      return { action: args.action, text: formatResult(cmd, data), data }
    },
  }
  ctx.tools.register(tool)
}

/** 模型偶尔会把数字写成字符串；这里只做保守的整形与动作校验。 */
function normalizeArgs(rawArgs) {
  const args = { ...(rawArgs ?? {}) }
  if (typeof args.action !== 'string' || !ACTIONS.includes(args.action)) {
    throw new Error(`action 必须是这些之一：${ACTIONS.join(' / ')}`)
  }
  for (const key of ['tabId', 'timeoutMs', 'maxChars', 'limit', 'offset']) {
    if (typeof args[key] === 'string' && args[key].trim() !== '' && Number.isFinite(Number(args[key]))) args[key] = Number(args[key])
  }
  for (const key of ['submit', 'multiple']) {
    if (typeof args[key] === 'string') args[key] = args[key] === 'true'
  }
  return args
}

const SEARCH_ENGINES = {
  bing: 'https://www.bing.com/search?q=',
  baidu: 'https://www.baidu.com/s?wd=',
  google: 'https://www.google.com/search?q=',
  duckduckgo: 'https://duckduckgo.com/?q=',
}

const ENGINE_HOSTS = {
  bing: /(^|\.)bing\.com$/,
  baidu: /(^|\.)baidu\.com$/,
  google: /(^|\.)google\./,
  duckduckgo: /(^|\.)duckduckgo\.com$/,
}

/** 用浏览器真的去搜：开新标签页 → 等加载 → 收标题/链接/正文。 */
async function searchWeb(args, bridge) {
  const query = String(args.text ?? args.value ?? '').trim()
  if (query === '') throw new Error('search 需要 text（搜索词）')
  const engine = SEARCH_ENGINES[args.engine] === undefined ? 'bing' : args.engine
  const url = `${SEARCH_ENGINES[engine]}${encodeURIComponent(query)}`
  const waitMs = Math.min(Math.max(Number(args.timeoutMs) || 20_000, 3_000), 60_000)
  const opened = await bridge.call('open', { url }, { timeoutMs: 15_000 })
  const tabId = opened?.tabId
  if (tabId === undefined) throw new Error('浏览器没有返回新标签页')
  try {
    await bridge.call('wait', { for: 'ready', tabId, timeoutMs: waitMs }, { timeoutMs: waitMs + 5_000 })
  } catch {
    // 页面可能一直有请求在跑，先读已有内容
  }
  const linkData = await bridge.call('links', { tabId, limit: Math.min(Number(args.limit) || 40, 100) }, { timeoutMs: 20_000 })
  const host = ENGINE_HOSTS[engine]
  const seen = new Set()
  const results = []
  for (const item of linkData?.items ?? []) {
    if (results.length >= 8) break
    let href
    try {
      href = new URL(item.href)
    } catch {
      continue
    }
    if (!/^https?:$/.test(href.protocol)) continue
    if (host.test(href.hostname)) continue
    const text = String(item.text ?? '').replace(/\s+/g, ' ').trim()
    if (text.length < 4 || seen.has(href.href)) continue
    seen.add(href.href)
    results.push({ title: text.slice(0, 120), url: href.href })
  }
  let page = { text: '', title: '', url }
  try {
    page = await bridge.call('read', { tabId, maxChars: Math.min(Number(args.maxChars) || 2500, 8000) }, { timeoutMs: 20_000 })
  } catch {}
  const lines = [`搜索「${query}」（${engine}）`, `结果页：${page.url ?? url}`]
  if (results.length === 0) lines.push('没从链接里认出结果，看下面的正文。')
  results.forEach((item, index) => lines.push(`${index + 1}. ${item.title}\n   ${item.url}`))
  const body = String(page.text ?? '').trim()
  if (body !== '') lines.push('', '页面正文（截断）：', body.slice(0, 2000))
  return {
    action: 'search',
    text: lines.join('\n'),
    data: { query, engine, tabId, url: page.url ?? url, results, text: body.slice(0, 2000) },
  }
}

async function saveScreenshot(data, home) {
  const base64 = String(data?.data ?? '')
  if (base64 === '') throw new Error('浏览器没返回截图内容')
  const dir = path.join(dataDir(home), 'shots')
  fs.mkdirSync(dir, { recursive: true })
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
  const file = path.join(dir, `shot-${stamp}.png`)
  fs.writeFileSync(file, Buffer.from(base64, 'base64'), { mode: 0o600 })
  const value = { path: file, width: data.width, height: data.height, mimeType: data.mimeType ?? 'image/png' }
  return { action: 'screenshot', text: formatResult('screenshot', value), data: value }
}

async function manage(args, bridge, { home, exec }) {
  switch (args.action) {
    case 'status': {
      const status = bridge.status()
      return { action: 'status', text: statusText(status), data: status }
    }
    case 'enable': {
      await bridge.setEnabled(true, '工具开启')
      return { action: 'enable', text: `桥接已开启：${bridge.url}\n下一步用 action="pair" 生成一次性配对码，在浏览器扩展里填。`, data: bridge.status() }
    }
    case 'disable': {
      await bridge.setEnabled(false, '工具关闭')
      return { action: 'disable', text: '桥接已关闭，浏览器扩展会断开。', data: bridge.status() }
    }
    case 'pair': {
      if (!bridge.running) await bridge.setEnabled(true, '工具开启并配对')
      const { code, expiresAt } = bridge.createPairingCode()
      const minutes = Math.max(1, Math.round((expiresAt - Date.now()) / 60_000))
      return {
        action: 'pair',
        text: `一次性配对码：${code}（${minutes} 分钟内有效，只能用一次）\n在浏览器扩展弹窗里填桥接地址 ${bridge.url} 和这个码；换到令牌后码立即作废。`,
        data: { code, expiresAt, url: bridge.url },
      }
    }
    case 'installs': {
      const installs = bridge.installs()
      if (installs.length === 0) return { action: 'installs', text: '还没有浏览器配对过。用 action="pair" 生成配对码。', data: { installs } }
      const lines = installs.map((entry) => {
        const state = entry.revoked ? '已吊销' : entry.connected ? '在线' : '离线'
        const seen = entry.lastSeenAt ? new Date(entry.lastSeenAt).toISOString().slice(0, 16).replace('T', ' ') : '从未'
        return `${entry.id} · ${entry.label} · ${state} · 最后在线 ${seen}`
      })
      return { action: 'installs', text: lines.join('\n'), data: { installs } }
    }
    case 'revoke': {
      const id = args.tokenId ?? args.ref
      if (id === undefined) throw new Error('revoke 需要 tokenId（先用 action="installs" 看列表）')
      const ok = bridge.revoke(id)
      if (!ok) throw new Error(`没有找到令牌 ${id}`)
      return { action: 'revoke', text: `已吊销 ${id}，那个浏览器下次连接会被拒绝。`, data: { id } }
    }
    default:
      throw new Error(`未知动作 ${args.action}`)
  }
}

function statusText(status) {
  const lines = []
  lines.push(status.running ? `桥接运行中：${status.url}` : '桥接已关闭')
  if (status.error) lines.push(`错误：${status.error}`)
  lines.push(`已连接浏览器：${status.connected} 个`)
  if (status.installs.length > 0) {
    for (const entry of status.installs) {
      lines.push(`- ${entry.label}（${entry.id}）${entry.revoked ? '已吊销' : entry.connected ? '在线' : '离线'}`)
    }
  } else {
    lines.push('还没有浏览器配对。')
  }
  if (status.pairing) lines.push(`待用配对码：${status.pairing.code}（${status.pairing.expiresInSec} 秒后失效）`)
  return lines.join('\n')
}
