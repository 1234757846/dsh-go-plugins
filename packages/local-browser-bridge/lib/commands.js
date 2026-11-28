// 命令目录：哪些命令敏感（走原生审批）、怎么把结果排成省上下文的文字。
import { redact } from './redact.js'

/** 每条命令的敏感性与审批时给用户看的一句话。 */
export const COMMANDS = {
  'tab.info': { sensitive: false },
  snapshot: { sensitive: false },
  read: { sensitive: false },
  links: { sensitive: false },
  screenshot: { sensitive: false },
  wait: { sensitive: false },
  scroll: { sensitive: false },
  back: { sensitive: false },
  forward: { sensitive: false },
  reload: { sensitive: false },
  tabs: { sensitive: false },
  'tab.select': { sensitive: false },
  click: { sensitive: true, reason: (params) => `点击页面元素 ${params.ref ?? ''}`.trim() },
  fill: { sensitive: true, reason: (params) => `向 ${params.ref ?? '输入框'} 填写内容（${short(params.text)}）` },
  select: { sensitive: true, reason: (params) => `在 ${params.ref ?? '下拉框'} 选择「${short(params.value ?? params.label)}」` },
  key: { sensitive: true, reason: (params) => `向页面发送按键 ${params.key ?? ''}`.trim() },
  navigate: { sensitive: false },
  open: { sensitive: false },
  dialog: {
    sensitive: true,
    reason: (params) =>
      params.op === 'policy' ? `设置原生弹窗策略为 ${params.policy ?? ''}` : `${params.op === 'accept' ? '接受' : '关闭'}原生弹窗`,
    // 只读的列弹窗不需要审批
    readOnly: (params) => params.op === 'list' || params.op === undefined,
  },
  cookies: { sensitive: true, reason: () => '读取 cookies 元数据（不含值）' },
}

export const ACTIONS = ['status', 'enable', 'disable', 'pair', 'installs', 'revoke', 'search', ...Object.keys(COMMANDS)]

export function isSensitive(cmd, params) {
  const entry = COMMANDS[cmd]
  if (entry === undefined || entry.sensitive !== true) return false
  if (entry.readOnly?.(params) === true) return false
  return true
}

export function reasonFor(cmd, params) {
  const entry = COMMANDS[cmd]
  const detail = entry?.reason?.(params) ?? cmd
  return `浏览器桥接：${detail}`
}

function short(value) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim()
  return text.length > 40 ? `${text.slice(0, 40)}…` : text
}

function clip(value, max) {
  const text = String(value ?? '')
  return text.length > max ? `${text.slice(0, max)}…` : text
}

function elementLine(element) {
  const parts = [element.ref, element.role ?? 'element']
  if (element.name) parts.push(`「${clip(element.name, 60)}」`)
  if (element.value !== undefined && element.value !== '') parts.push(`= ${JSON.stringify(clip(element.value, 60))}`)
  if (element.checked !== undefined) parts.push(element.checked ? '☑' : '☐')
  if (element.disabled === true) parts.push('（不可用）')
  if (element.offScreen === true) parts.push('（需滚动）')
  if (element.href) parts.push(`→ ${clip(element.href, 90)}`)
  return parts.join(' ')
}

/**
 * 把扩展返回的原始结果排成模型读得懂的短文本。
 * @param {string} cmd
 * @param {Record<string, any>} data
 */
export function formatResult(cmd, data) {
  if (data === null || typeof data !== 'object') return String(data ?? '')
  switch (cmd) {
    case 'snapshot': {
      const lines = []
      lines.push(`页面：${clip(data.title ?? '', 80) || '（无标题）'}`)
      if (data.url) lines.push(`URL：${clip(data.url, 200)}`)
      if (data.dialog) lines.push(`弹窗：${data.dialog.type}「${clip(data.dialog.message, 120)}」`)
      const elements = Array.isArray(data.elements) ? data.elements : []
      lines.push(`可交互元素 ${elements.length} 个（用 ref 操作）：`)
      for (const element of elements) lines.push(elementLine(element))
      if (elements.length === 0) lines.push('（这页没有可交互元素）')
      if (data.truncated === true) lines.push(`（还有更多元素，先用 wait 或滚动，再用 snapshot 的 offset 继续）`)
      return redact(lines.join('\n'))
    }
    case 'read': {
      const head = [`页面：${clip(data.title ?? '', 80) || '（无标题）'}`, `URL：${clip(data.url ?? '', 200)}`]
      if (data.truncated === true) head.push(`（正文已截断，共 ${data.length ?? '?'} 字，可调大 maxChars 或先 snapshot 再按区域读）`)
      return redact(`${head.join('\n')}\n\n${data.text ?? ''}`)
    }
    case 'links': {
      const items = Array.isArray(data.items) ? data.items : []
      if (items.length === 0) return '这页没有链接。'
      return redact(items.map((item) => `${item.ref ? `${item.ref} ` : ''}${clip(item.text, 60) || '（无文字）'} → ${clip(item.href, 200)}`).join('\n'))
    }
    case 'tabs': {
      const items = Array.isArray(data.items) ? data.items : []
      if (items.length === 0) return '没有可用的标签页。'
      return items.map((item) => `${item.active ? '*' : ' '} ${item.id} ${clip(item.title, 60) || '（无标题）'} — ${clip(item.url, 120)}`).join('\n')
    }
    case 'tab.info': {
      return `标签页 ${data.id ?? '?'}：${clip(data.title, 80) || '（无标题）'}\nURL：${clip(data.url, 200)}`
    }
    case 'screenshot': {
      const size = `${data.width ?? '?'}×${data.height ?? '?'}`
      return `已截图（${size}），保存到：${data.path ?? '（未保存）'}\n需要看图就用 read_image 打开这个路径。`
    }
    case 'open': {
      return `已打开新标签页（${data.tabId ?? '?'}）：${clip(data.url ?? '', 200)}`
    }
    case 'wait': {
      return `等待完成：${data.detail ?? '条件已满足'}`
    }
    case 'dialog': {
      const items = Array.isArray(data.items) ? data.items : data.dialog ? [data.dialog] : []
      if (items.length === 0) return '当前没有待处理的弹窗。'
      return items.map((item) => `${item.type}「${clip(item.message, 160)}」${item.handled ? '（已处理）' : ''}`).join('\n')
    }
    case 'cookies': {
      const items = Array.isArray(data.items) ? data.items : []
      if (items.length === 0) return '没有可读的 cookie。'
      const lines = items.map((item) => {
        const flags = [item.secure ? 'Secure' : '', item.httpOnly ? 'HttpOnly' : '', item.session ? 'Session' : '']
          .filter(Boolean)
          .join('/')
        return `${item.name} · ${clip(item.domain, 60)} · 过期 ${item.expirationDate ? new Date(item.expirationDate * 1000).toISOString().slice(0, 10) : '会话'}${flags ? ` · ${flags}` : ''}`
      })
      lines.push('（只返回元数据，cookie 真值留在浏览器侧）')
      return lines.join('\n')
    }
    default: {
      return typeof data.detail === 'string' ? data.detail : JSON.stringify(data).slice(0, 2000)
    }
  }
}
