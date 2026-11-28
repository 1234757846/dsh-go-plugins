// 页面内执行器：快照（只列可交互元素并打 aria-ref）、读正文、链接、
// 点击 / 填写 / 按键 / 下拉 / 等待 / 滚动 / 弹窗状态。
// 运行在扩展的隔离世界；弹窗拦截在 main-world.js 里做，两者用 postMessage 沟通。
;(() => {
  if (window.__dshBridgeContentLoaded) return
  window.__dshBridgeContentLoaded = true

  const api = globalThis.browser ?? globalThis.chrome
  // Firefox MV2 没有 world:MAIN 的 content_scripts，用 script 标签把弹窗接管脚本塞进主世界。
  try {
    if (api.runtime.getManifest().manifest_version === 2 && document.documentElement.dataset.dshMain !== '1') {
      document.documentElement.dataset.dshMain = '1'
      const script = document.createElement('script')
      script.src = api.runtime.getURL('main-world.js')
      script.onload = () => script.remove()
      ;(document.head ?? document.documentElement).appendChild(script)
    }
  } catch {}

  const REF_ATTR = 'data-dsh-ref'
  const MAX_TEXT = 200_000
  let refSeq = 0
  let dialogPolicy = 'dismiss'
  let dialogs = []

  // ---------- 弹窗（来自 main-world.js） ----------
  window.addEventListener('message', (event) => {
    if (event.source !== window) return
    const data = event.data
    if (data === null || typeof data !== 'object' || data.__dshBridge !== 'dialog') return
    if (data.kind === 'policy') {
      dialogPolicy = data.policy === 'accept' ? 'accept' : 'dismiss'
      return
    }
    if (data.kind === 'opened') {
      dialogs.unshift({ id: data.id, type: data.type, message: String(data.message ?? '').slice(0, 500), answeredWith: data.answeredWith, at: Date.now() })
      if (dialogs.length > 10) dialogs.length = 10
    }
  })

  function syncPolicy() {
    window.postMessage({ __dshBridge: 'dialog-policy', policy: dialogPolicy }, '*')
  }

  // ---------- 基础工具 ----------
  const norm = (value) => String(value ?? '').replace(/\s+/g, ' ').trim()

  function visible(element) {
    if (!(element instanceof Element)) return false
    const rect = element.getBoundingClientRect()
    if (rect.width < 2 || rect.height < 2) return false
    const style = getComputedStyle(element)
    if (style.visibility === 'hidden' || style.display === 'none') return false
    if (Number(style.opacity) === 0) return false
    if (element.closest('[aria-hidden="true"]') !== null) return false
    return true
  }

  function accessibleName(element) {
    const aria = norm(element.getAttribute('aria-label'))
    if (aria !== '') return aria
    const labelledby = element.getAttribute('aria-labelledby')
    if (labelledby !== null && labelledby !== '') {
      const text = norm(
        labelledby
          .split(/\s+/)
          .map((id) => document.getElementById(id)?.innerText ?? '')
          .join(' '),
      )
      if (text !== '') return text
    }
    if (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement) {
      const label = element.labels?.[0]?.innerText
      if (label && norm(label) !== '') return norm(label)
      return norm(element.placeholder || element.getAttribute('aria-placeholder') || element.name || element.title)
    }
    if (element instanceof HTMLSelectElement) {
      const label = element.labels?.[0]?.innerText
      if (label && norm(label) !== '') return norm(label)
      return norm(element.name || element.title)
    }
    const text = norm(element.innerText || element.textContent)
    if (text !== '') return text.slice(0, 200)
    return norm(element.getAttribute('alt') || element.title || element.getAttribute('href') || '')
  }

  function roleOf(element) {
    const explicit = element.getAttribute('role')
    if (explicit !== null && explicit !== '') return explicit.split(/\s+/)[0]
    const tag = element.tagName.toLowerCase()
    if (tag === 'a') return element.hasAttribute('href') ? 'link' : 'generic'
    if (tag === 'button') return 'button'
    if (tag === 'select') return element.multiple ? 'listbox' : 'combobox'
    if (tag === 'textarea') return 'textbox'
    if (tag === 'summary') return 'button'
    if (tag === 'input') {
      const type = (element.getAttribute('type') ?? 'text').toLowerCase()
      if (['button', 'submit', 'reset', 'image'].includes(type)) return 'button'
      if (type === 'checkbox') return 'checkbox'
      if (type === 'radio') return 'radio'
      if (type === 'range') return 'slider'
      if (type === 'file') return 'file'
      if (type === 'search') return 'searchbox'
      if (type === 'number') return 'spinbutton'
      if (type === 'hidden') return 'hidden'
      return 'textbox'
    }
    if (element.isContentEditable) return 'textbox'
    return 'generic'
  }

  function assignRef(element) {
    const existing = element.getAttribute(REF_ATTR)
    if (existing !== null && existing !== '') return existing
    refSeq += 1
    const ref = `e${refSeq}`
    element.setAttribute(REF_ATTR, ref)
    return ref
  }

  function resolveRef(ref) {
    if (typeof ref !== 'string' || !/^e\d+$/.test(ref)) throw new Error('ref 格式不对，用 snapshot 里的 e1、e2 这种')
    const element = document.querySelector(`[${REF_ATTR}="${ref}"]`)
    if (element === null || !element.isConnected) throw new Error(`元素 ${ref} 不在了，页面可能变了：重新 snapshot 一次`)
    return element
  }

  function describeElement(element) {
    const ref = assignRef(element)
    const role = roleOf(element)
    const item = { ref, role, name: accessibleName(element) }
    if (element instanceof HTMLInputElement) {
      if (element.type === 'password') item.value = '•••'
      else if (element.type === 'checkbox' || element.type === 'radio') item.checked = element.checked
      else item.value = element.value
      if (element.disabled) item.disabled = true
    } else if (element instanceof HTMLTextAreaElement) {
      item.value = element.value
      if (element.disabled) item.disabled = true
    } else if (element instanceof HTMLSelectElement) {
      item.value = element.selectedOptions?.[0]?.text ?? element.value
      if (element.disabled) item.disabled = true
    } else if (element.isContentEditable) {
      item.value = norm(element.innerText).slice(0, 120)
    } else if (element.getAttribute('aria-checked') !== null) {
      item.checked = element.getAttribute('aria-checked') === 'true'
    }
    if (element.tagName.toLowerCase() === 'a' && element.href) item.href = element.href
    const rect = element.getBoundingClientRect()
    if (rect.bottom < 0 || rect.top > window.innerHeight) item.offScreen = true
    return item
  }

  const SNAPSHOT_SELECTOR = [
    'a[href]',
    'button',
    'input:not([type="hidden"])',
    'select',
    'textarea',
    'summary',
    '[contenteditable=""]',
    '[contenteditable="true"]',
    '[role="button"]',
    '[role="link"]',
    '[role="checkbox"]',
    '[role="radio"]',
    '[role="tab"]',
    '[role="menuitem"]',
    '[role="option"]',
    '[role="switch"]',
    '[role="combobox"]',
    '[role="textbox"]',
    '[role="searchbox"]',
    '[onclick]',
    '[tabindex]:not([tabindex="-1"])',
  ].join(',')

  function collect(limit, offset) {
    const seen = new Set()
    const elements = []
    for (const element of document.querySelectorAll(SNAPSHOT_SELECTOR)) {
      if (elements.length >= offset + limit) break
      if (seen.has(element)) continue
      if (!visible(element)) continue
      const tag = element.tagName.toLowerCase()
      if (tag === 'html' || tag === 'body') continue
      // 链接里的 span 之类不重复列
      const parent = element.parentElement?.closest('a, button')
      if (parent !== null && parent !== element && parent.contains(element)) continue
      seen.add(element)
      elements.push(element)
    }
    const slice = elements.slice(offset, offset + limit).map(describeElement)
    return { elements: slice, truncated: elements.length > offset + limit }
  }

  // ---------- 命令 ----------
  async function snapshot(params) {
    const limit = clamp(params.limit ?? 120, 1, 300)
    const offset = clamp(params.offset ?? 0, 0, 5000)
    const { elements, truncated } = collect(limit, offset)
    return {
      title: document.title,
      url: location.href,
      readyState: document.readyState,
      dialog: dialogs[0],
      elements,
      truncated,
    }
  }

  async function read(params) {
    const maxChars = clamp(params.maxChars ?? 6000, 200, 20_000)
    const root = document.querySelector('main, article, [role="main"]') ?? document.body
    let text = root?.innerText ?? ''
    text = text.replace(/\n{3,}/g, '\n\n').trim()
    if (text.length > MAX_TEXT) text = text.slice(0, MAX_TEXT)
    const truncated = text.length > maxChars
    return {
      title: document.title,
      url: location.href,
      text: truncated ? text.slice(0, maxChars) : text,
      truncated,
      length: text.length,
    }
  }

  async function links(params) {
    const limit = clamp(params.limit ?? 80, 1, 300)
    const items = []
    const seen = new Set()
    for (const anchor of document.querySelectorAll('a[href]')) {
      if (items.length >= limit) break
      const href = anchor.href
      if (!href || href.startsWith('javascript:') || seen.has(href)) continue
      seen.add(href)
      if (!visible(anchor)) continue
      items.push({ ref: assignRef(anchor), text: norm(anchor.innerText || anchor.textContent).slice(0, 120), href })
    }
    return { title: document.title, url: location.href, items }
  }

  async function click(params) {
    const element = resolveRef(params.ref)
    element.scrollIntoView({ block: 'center', inline: 'center' })
    await frame()
    const name = accessibleName(element).slice(0, 60)
    if (typeof element.focus === 'function') element.focus({ preventScroll: true })
    element.click()
    await frame()
    return { detail: `已点击「${name || params.ref}」`, url: location.href }
  }

  async function fill(params) {
    const element = resolveRef(params.ref)
    const text = String(params.text ?? '')
    element.scrollIntoView({ block: 'center' })
    if (typeof element.focus === 'function') element.focus({ preventScroll: true })
    if (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement) {
      const proto = element instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
      const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set
      if (setter) setter.call(element, text)
      else element.value = text
      element.dispatchEvent(new Event('input', { bubbles: true }))
      element.dispatchEvent(new Event('change', { bubbles: true }))
    } else if (element.isContentEditable) {
      element.textContent = text
      element.dispatchEvent(new InputEvent('input', { bubbles: true, data: text }))
    } else {
      throw new Error('这个元素不是输入框，先 snapshot 看看 ref 对不对')
    }
    if (params.submit === true) await pressKey(element, 'Enter')
    return { detail: `已填写「${accessibleName(element).slice(0, 40) || params.ref}」` }
  }

  async function select(params) {
    const element = resolveRef(params.ref)
    const want = String(params.value ?? params.label ?? '')
    if (element instanceof HTMLSelectElement) {
      const options = [...element.options]
      const match =
        options.find((option) => option.value === want) ??
        options.find((option) => norm(option.text) === norm(want)) ??
        options.find((option) => norm(option.text).includes(norm(want)))
      if (match === undefined) throw new Error(`下拉框里没有「${want}」`)
      if (params.multiple === true) match.selected = true
      else element.value = match.value
      element.dispatchEvent(new Event('input', { bubbles: true }))
      element.dispatchEvent(new Event('change', { bubbles: true }))
      return { detail: `已选择「${norm(match.text)}」`, value: match.value }
    }
    // 自定义下拉：点开再找选项
    element.click()
    await frame(120)
    const candidates = [...document.querySelectorAll('[role="option"], li, [role="menuitem"]')].filter(
      (node) => visible(node) && norm(node.innerText).includes(norm(want)),
    )
    if (candidates.length === 0) throw new Error(`没找到选项「${want}」，可以 snapshot 后直接点那个元素`)
    candidates[0].click()
    await frame(80)
    return { detail: `已选择「${norm(candidates[0].innerText).slice(0, 40)}」` }
  }

  const MODIFIERS = { ctrl: 'ctrlKey', control: 'ctrlKey', alt: 'altKey', shift: 'shiftKey', meta: 'metaKey', cmd: 'metaKey' }
  const KEY_ALIASES = { esc: 'Escape', return: 'Enter', del: 'Delete', space: ' ' }

  async function pressKey(target, combo) {
    const parts = String(combo).split('+').map((part) => part.trim()).filter(Boolean)
    const rawKey = parts.pop() ?? ''
    const key = KEY_ALIASES[rawKey.toLowerCase()] ?? (rawKey.length === 1 ? rawKey : rawKey)
    const init = { key, bubbles: true, cancelable: true, composed: true }
    for (const part of parts) {
      const flag = MODIFIERS[part.toLowerCase()]
      if (flag) init[flag] = true
    }
    if (key.length === 1 && /[A-Z]/.test(key) && init.shiftKey !== true) {
      // 大写字母本身已含 Shift 语义，不再额外加修饰
    }
    const down = new KeyboardEvent('keydown', init)
    target.dispatchEvent(down)
    if (key.length === 1) target.dispatchEvent(new KeyboardEvent('keypress', init))
    target.dispatchEvent(new KeyboardEvent('keyup', init))
    return { detail: `已发送按键 ${combo}`, defaultPrevented: down.defaultPrevented }
  }

  async function key(params) {
    const target = params.ref ? resolveRef(params.ref) : document.activeElement ?? document.body
    const result = await pressKey(target, params.key ?? 'Enter')
    await frame(60)
    return result
  }

  async function scroll(params) {
    const delta = Math.round(window.innerHeight * 0.8) * (params.direction === 'up' ? -1 : 1)
    window.scrollBy({ top: delta, behavior: 'instant' })
    await frame(120)
    return { detail: `已滚动到 ${Math.round(window.scrollY)}px`, scrollY: Math.round(window.scrollY) }
  }

  async function wait(params) {
    const kind = params.for ?? 'ready'
    const value = String(params.text ?? params.value ?? params.url ?? '')
    const timeout = clamp(params.timeoutMs ?? 10_000, 200, 60_000)
    const started = Date.now()
    const check = () => {
      switch (kind) {
        case 'ready':
          return document.readyState === 'complete'
        case 'element':
          return value === '' ? false : document.querySelector(value) !== null
        case 'gone':
          return value === '' ? false : document.querySelector(value) === null
        case 'text':
          return value !== '' && (document.body?.innerText ?? '').includes(value)
        case 'url':
          return value !== '' && location.href.includes(value)
        default:
          throw new Error(`不认识的等待条件 ${kind}`)
      }
    }
    while (Date.now() - started < timeout) {
      if (check()) return { detail: `条件已满足（${kind}${value ? `: ${value.slice(0, 60)}` : ''}）`, elapsedMs: Date.now() - started }
      await sleep(150)
    }
    throw new Error(`等待超时（${timeout}ms）：${kind}${value ? ` ${value.slice(0, 60)}` : ''}`)
  }

  async function dialog(params) {
    if (params.op === 'policy') {
      dialogPolicy = params.policy === 'accept' ? 'accept' : 'dismiss'
      syncPolicy()
      return { detail: `弹窗策略已设为 ${dialogPolicy === 'accept' ? '自动接受' : '自动关闭'}`, policy: dialogPolicy }
    }
    if (params.op === 'accept' || params.op === 'dismiss') {
      dialogPolicy = params.op === 'accept' ? 'accept' : 'dismiss'
      syncPolicy()
      return { detail: `后续页面弹窗会${params.op === 'accept' ? '自动接受' : '自动关闭'}`, policy: dialogPolicy }
    }
    return { items: dialogs, policy: dialogPolicy }
  }

  async function tabInfo() {
    return {
      title: document.title,
      url: location.href,
      readyState: document.readyState,
      dialog: dialogs[0],
    }
  }

  async function viewport() {
    return {
      width: Math.round(window.innerWidth * (window.devicePixelRatio || 1)),
      height: Math.round(window.innerHeight * (window.devicePixelRatio || 1)),
      dpr: window.devicePixelRatio || 1,
    }
  }

  async function history(params) {
    if (params.direction === 'forward') history.forward()
    else history.back()
    await frame(200)
    return { detail: params.direction === 'forward' ? '已前进' : '已后退', url: location.href }
  }

  async function cookieNames() {
    const names = document.cookie
      .split(';')
      .map((part) => part.split('=')[0].trim())
      .filter(Boolean)
      .map((name) => ({ name, domain: location.hostname, session: true }))
    return { items: names }
  }

  const HANDLERS = {
    ping: async () => ({ pong: true, url: location.href }),
    viewport,
    history,
    'cookie-names': cookieNames,
    snapshot,
    read,
    links,
    click,
    fill,
    select,
    key,
    scroll,
    wait,
    dialog,
    'tab.info': tabInfo,
  }

  api.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (message === null || typeof message !== 'object' || message.channel !== 'dsh-bridge') return undefined
    const handler = HANDLERS[message.cmd]
    if (handler === undefined) {
      sendResponse({ ok: false, error: `页面里不支持命令 ${message.cmd}` })
      return undefined
    }
    Promise.resolve()
      .then(() => handler(message.params ?? {}))
      .then(
        (data) => sendResponse({ ok: true, data }),
        (error) => sendResponse({ ok: false, error: String(error?.message ?? error) }),
      )
    return true
  })

  // 新页面开始时同步一次策略
  syncPolicy()

  function clamp(value, min, max) {
    const number = Number(value)
    if (!Number.isFinite(number)) return min
    return Math.min(max, Math.max(min, Math.trunc(number)))
  }
  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms))
  }
  function frame(ms = 30) {
    return sleep(ms)
  }
})()
