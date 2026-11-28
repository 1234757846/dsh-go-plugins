// local-browser-bridge — 把浏览器桥接内置进 dsh-go 引擎。
//
// 引擎里跑一个只监听 127.0.0.1:8790 的 HTTP + WebSocket 服务：浏览器扩展连过来，
// 模型通过 `browser` 工具发命令。默认关闭；面板或工具都能一键开关。
// 令牌按安装独立、可逐个吊销；cookies 只回元数据；敏感命令先走原生审批。
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { BrowserBridge } from './bridge.js'
import { registerBrowserTool } from './tool.js'
import { artifactUrls, helpData, helpView, panelData, panelView, stripText } from './view.js'

export const name = 'local-browser-bridge'

const PLUGIN_DIR = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const RELEASE_DIR = path.join(PLUGIN_DIR, 'release')

function dshHome() {
  const fromEnv = process.env.DSH_HOME
  if (typeof fromEnv === 'string' && fromEnv !== '') return fromEnv
  return path.join(os.homedir(), '.dsh')
}

export function apply(ctx) {
  const home = dshHome()
  const panelEmitters = new Set()
  const stripEmitters = new Set()
  let bridge

  const notify = () => {
    for (const entry of panelEmitters) {
      try {
        entry.push()
      } catch {}
    }
    for (const entry of stripEmitters) {
      try {
        entry.emit(stripText(bridge, entry.caps))
      } catch {}
    }
  }

  bridge = new BrowserBridge({
    home,
    downloadsDir: RELEASE_DIR,
    log: () => {},
    onChange: notify,
  })
  bridge.panelEmitters = panelEmitters

  bridge.boot().catch(() => {})

  ctx.inject(['tools'], (scope) => {
    registerBrowserTool(scope, bridge, { home })
  })

  ctx.inject(['dshGo'], (scope) => {
    const dshGo = scope.dshGo

    dshGo.strip('bb-strip', (_scope, emit, caps) => {
      const entry = { emit, caps }
      stripEmitters.add(entry)
      emit(stripText(bridge, caps))
      const timer = setInterval(() => {
        try {
          emit(stripText(bridge, caps))
        } catch {}
      }, 60_000)
      timer.unref?.()
      return () => {
        clearInterval(timer)
        stripEmitters.delete(entry)
      }
    })

    dshGo.panel('bb', {
      view: panelView,
      data: panelData(bridge, RELEASE_DIR, ''),
      actions: {
        async toggle(_scope, event) {
          const zh = !String(event?.locale ?? '').startsWith('en')
          const next = !bridge.running
          try {
            await bridge.setEnabled(next, zh ? '面板关闭' : 'panel')
          } catch (error) {
            return { toast: zh ? `没开起来：${String(error?.message ?? error).slice(0, 40)}` : 'Cannot start the bridge', refresh: true }
          }
          return { toast: next ? (zh ? '桥接已开启' : 'Bridge on') : zh ? '桥接已关闭' : 'Bridge off', refresh: true }
        },
        async pair(_scope, event) {
          const zh = !String(event?.locale ?? '').startsWith('en')
          if (!bridge.running) {
            try {
              await bridge.setEnabled(true, '面板配对')
            } catch {
              return { toast: zh ? '桥接没开起来' : 'Bridge failed to start', refresh: true }
            }
          }
          const { code } = bridge.createPairingCode()
          return { copy: code, toast: zh ? `配对码 ${code} 已复制` : `Code ${code} copied`, refresh: true }
        },
        refresh() {
          return { refresh: true }
        },
        revoke(_scope, event) {
          const zh = !String(event?.locale ?? '').startsWith('en')
          const id = event?.value?.id ?? event?.value
          if (typeof id !== 'string' || !bridge.revoke(id)) return { toast: zh ? '没找到这个令牌' : 'Token not found', refresh: true }
          return { toast: zh ? '已吊销，那个浏览器会断开' : 'Revoked', refresh: true }
        },
      },
    })

    dshGo.panel('bb-help', {
      view: helpView,
      data: helpData(bridge, RELEASE_DIR, ''),
      actions: {
        refresh() {
          return { refresh: true }
        },
        'copy-xpi'(_scope, event) {
          return copyArtifact(event, 'xpi', bridge, RELEASE_DIR)
        },
        'copy-zip'(_scope, event) {
          return copyArtifact(event, 'zip', bridge, RELEASE_DIR)
        },
        'copy-url'() {
          return { copy: bridge.url, toast: '桥接地址已复制' }
        },
      },
    })
  })

  ctx.on('dispose', () => {
    bridge.stop('插件卸载').catch(() => {})
  })
}

function copyArtifact(event, kind, bridge, releaseDir) {
  const zh = !String(event?.locale ?? '').startsWith('en')
  const urls = artifactUrls(bridge, releaseDir)
  const url = urls[kind]
  if (url === '') {
    return {
      toast: zh
        ? `没有 ${kind} 包：先在插件目录运行 node extension/build.mjs`
        : `No ${kind} package yet: run node extension/build.mjs`,
    }
  }
  return { copy: url, toast: zh ? '下载地址已复制，用浏览器打开' : 'Download URL copied' }
}
