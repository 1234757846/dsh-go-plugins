// 原生面板：桥接开关、配对码、令牌吊销、扩展下载、最近日志。
import fs from 'node:fs'
import path from 'node:path'

const zhOf = (caps) => !String(caps?.locale ?? '').startsWith('en')

export function panelView(_scope, caps) {
  const zh = zhOf(caps)
  return {
    type: 'stack',
    title: zh ? '浏览器桥接' : 'Browser bridge',
    children: [
      {
        type: 'row',
        children: [
          { type: 'metric', label: zh ? '状态' : 'Status', value: { $: 'data.statusText' }, tone: { $: 'data.statusTone' } },
          { type: 'metric', label: zh ? '已连接' : 'Connected', value: { $: 'data.connected' } },
          { type: 'metric', label: zh ? '端口' : 'Port', value: { $: 'data.port' } },
        ],
      },
      { type: 'callout', text: { $: 'data.note' }, tone: { $: 'data.noteTone' } },
      {
        type: 'actions',
        items: [
          { label: { $: 'data.toggleLabel' }, action: 'toggle', style: 'primary' },
          { label: zh ? '生成配对码' : 'Pair code', action: 'pair', icon: 'qr' },
          { label: zh ? '刷新' : 'Refresh', action: 'refresh', icon: 'refresh' },
        ],
      },
      {
        type: 'keyValue',
        items: [
          [zh ? '配对码' : 'Pair code', { $: 'data.pairCode' }],
          [zh ? '有效期' : 'Expires', { $: 'data.pairHint' }],
          [zh ? '桥接地址' : 'Bridge URL', { $: 'data.bridgeUrl' }],
        ],
      },
      {
        type: 'list',
        items: { $: 'data.installs' },
      },
      { type: 'text', text: zh ? '最近日志（已脱敏）' : 'Recent log (redacted)', tone: 'muted' },
      { type: 'list', items: { $: 'data.recent' } },
    ],
  }
}

export function helpView(_scope, caps) {
  const zh = zhOf(caps)
  return {
    type: 'stack',
    title: zh ? '安装浏览器扩展' : 'Install the extension',
    children: [
      {
        type: 'steps',
        items: [
          { label: zh ? '在浏览器里装扩展' : 'Install in the browser', status: 'current', detail: zh ? 'Firefox 用 .xpi；Chromium 系解压 .zip 后「加载已解压的扩展程序」，或装 .crx' : 'Firefox: .xpi; Chromium: load the unpacked .zip or install the .crx' },
          { label: zh ? '生成一次性配对码' : 'Generate a one-time code', status: 'todo', detail: zh ? '在「浏览器桥接」面板点「生成配对码」' : 'Tap “Pair code” in the bridge panel' },
          { label: zh ? '在扩展里填地址和配对码' : 'Paste URL and code in the extension', status: 'todo', detail: zh ? '地址就是下面的桥接地址，扩展会换成自己独立的令牌' : 'The extension exchanges it for its own token' },
          { label: zh ? '让助手操作' : 'Let the assistant drive', status: 'todo', detail: zh ? '对助手说「用浏览器打开…」，敏感操作会先问你' : 'Ask the assistant to use the browser; sensitive steps ask you first' },
        ],
      },
      {
        type: 'keyValue',
        items: [
          [zh ? 'Firefox 包' : 'Firefox', { $: 'data.xpi' }],
          [zh ? 'Chromium 包' : 'Chromium', { $: 'data.zip' }],
          [zh ? 'CRX 包' : 'CRX', { $: 'data.crx' }],
        ],
      },
      {
        type: 'actions',
        items: [
          { label: zh ? '复制 Firefox 地址' : 'Copy Firefox URL', action: 'copy-xpi', icon: 'download' },
          { label: zh ? '复制 Chromium 地址' : 'Copy Chromium URL', action: 'copy-zip', icon: 'download' },
          { label: zh ? '复制桥接地址' : 'Copy bridge URL', action: 'copy-url', icon: 'link' },
          { label: zh ? '刷新' : 'Refresh', action: 'refresh', icon: 'refresh' },
        ],
      },
      { type: 'callout', text: { $: 'data.downloadNote' }, tone: 'info' },
    ],
  }
}

/** 下载地址：桥接没开也能看，但只有开了才能下载。 */
export function artifactUrls(bridge, releaseDir) {
  const base = `http://127.0.0.1:${bridge.port}`
  const has = (name) => {
    try {
      return fs.statSync(path.join(releaseDir, name)).size > 0
    } catch {
      return false
    }
  }
  return {
    xpi: has('browser-bridge-firefox.xpi') ? `${base}/downloads/browser-bridge-firefox.xpi` : '',
    zip: has('browser-bridge-chromium.zip') ? `${base}/downloads/browser-bridge-chromium.zip` : '',
    crx: has('browser-bridge-chromium.crx') ? `${base}/downloads/browser-bridge-chromium.crx` : '',
  }
}

/**
 * 面板数据：状态、配对码、安装列表（每个带吊销动作）、日志。
 * @param {import('./bridge.js').BrowserBridge} bridge
 * @param {string} releaseDir
 * @param {() => string} releasesUrl
 */
export function panelData(bridge, releaseDir, releasesUrl) {
  return (scope, emit, caps) => {
    const zh = zhOf(caps)
    const push = () => {
      const status = bridge.status()
      const installs = status.installs.map((entry) => ({
        title: `${entry.label}${entry.connected ? (zh ? ' · 在线' : ' · online') : entry.revoked ? (zh ? ' · 已吊销' : ' · revoked') : ''}`,
        subtitle: `${entry.id} · ${zh ? '最后在线' : 'last seen'} ${entry.lastSeenAt ? new Date(entry.lastSeenAt).toLocaleString() : '—'}`,
        trailing: entry.revoked ? undefined : zh ? '吊销' : 'Revoke',
        tone: entry.revoked ? 'muted' : entry.connected ? 'good' : undefined,
        action: entry.revoked ? undefined : { id: 'revoke', args: { id: entry.id } },
      }))
      const pairing = status.pairing
      emit({
        statusText: status.running ? (zh ? '运行中' : 'Running') : zh ? '已关闭' : 'Off',
        statusTone: status.running ? 'good' : 'warn',
        connected: String(status.connected),
        port: String(status.port),
        toggleLabel: status.running ? (zh ? '关闭桥接' : 'Turn off') : zh ? '开启桥接' : 'Turn on',
        bridgeUrl: status.url,
        pairCode: pairing ? pairing.code : '—',
        pairHint: pairing ? (zh ? `${pairing.expiresInSec} 秒内有效，用一次就作废` : `${pairing.expiresInSec}s left, single use`) : zh ? '点「生成配对码」' : 'Tap “Pair code”',
        note: status.error
          ? (zh ? `端口被占用或监听失败：${status.error}` : `Cannot listen: ${status.error}`)
          : status.running
            ? status.connected > 0
              ? zh
                ? '浏览器已连上，助手可以直接用 browser 工具。'
                : 'A browser is connected; the assistant can use the browser tool.'
              : zh
                ? '等浏览器扩展连过来：先装扩展，再填配对码。'
                : 'Waiting for the extension: install it, then paste the pairing code.'
            : zh
              ? '桥接默认关闭。开启后扩展才能连上；关掉会立刻断开所有浏览器。'
              : 'The bridge is off by default. Turn it on so the extension can connect.',
        noteTone: status.error ? 'bad' : status.running ? (status.connected > 0 ? 'good' : 'info') : 'warn',
        installs,
        recent: status.recent.slice(0, 8).map((line) => ({ title: line })),
      })
    }
    push()
    const entry = { push, caps }
    bridge.panelEmitters.add(entry)
    return () => bridge.panelEmitters.delete(entry)
  }
}

export function helpData(bridge, releaseDir, releasesUrl) {
  return (scope, emit, caps) => {
    const zh = zhOf(caps)
    const push = () => {
      const urls = artifactUrls(bridge, releaseDir)
      const missing = urls.xpi === '' && urls.zip === ''
      emit({
        xpi: urls.xpi || (zh ? '未打包（运行 extension/build.mjs）' : 'not built'),
        zip: urls.zip || (zh ? '未打包' : 'not built'),
        crx: urls.crx || (zh ? '未打包' : 'not built'),
        downloadNote: missing
          ? zh
            ? '还没有安装包：在插件目录运行 node extension/build.mjs 生成 .xpi / .zip / .crx。'
            : 'No packages yet: run node extension/build.mjs in the plugin directory.'
          : zh
            ? '手机浏览器装扩展：Firefox 直接打开 .xpi 地址安装；Chromium 系需要支持扩展的版本（如 Kiwi），下载 .zip 解压后从「加载已解压的扩展程序」导入。'
            : 'On the phone: open the .xpi URL in Firefox; for Chromium builds that allow extensions, unpack the .zip and load it unpacked.',
      })
    }
    push()
    const entry = { push, caps }
    bridge.panelEmitters.add(entry)
    return () => bridge.panelEmitters.delete(entry)
  }
}

export function stripText(bridge, caps) {
  const zh = zhOf(caps)
  const status = bridge.status()
  if (!status.running) return { text: zh ? '浏览器桥接已关闭' : 'Browser bridge off', tone: 'muted' }
  if (status.connected > 0) return { text: zh ? `浏览器已连接 ${status.connected}` : `Browser ${status.connected} connected`, tone: 'good' }
  return { text: zh ? '浏览器桥接待连接' : 'Browser bridge waiting', tone: 'warn' }
}
