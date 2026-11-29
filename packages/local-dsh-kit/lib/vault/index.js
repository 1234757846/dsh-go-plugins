// local-chat-vault — log in on a disk once, carry every conversation to a new phone.
//
// Host half only: the manifest (package.json "dshGo") declares the strip, the
// panel and the session menu item. This file backs up the engine's session store
// to phone storage and syncs it with the user's WebDAV folder.
import fs from 'node:fs'
import path from 'node:path'
import {
  NAME,
  backupRoot,
  createBackup,
  dshHome,
  humanBytes,
  listBackups,
  readState,
  relativeTime,
  restoreBackup,
  scanSessions,
  writeState,
} from './vault.js'
import { readConfig, syncBoth, syncUp } from './sync.js'
import { installScript, pingGateway, restore as restoreAccount, summary, upload as uploadAccount } from './account.js'
import {
  applyInstructionBlock,
  forget,
  instructionFile,
  listFacts,
  readMemory,
  remember,
  syncMemory,
} from './memory.js'

const PANEL = 'vault'
const MAX_ROWS = 6
const LOGIN_COMMAND = `node ${path.join(dshHome(), 'dsh-go', 'plugins', 'local-dsh-kit', 'bin', 'login.mjs')}`

const en = (locale) => String(locale ?? '').toLowerCase().startsWith('en')

function deviceName() {
  try {
    return fs.readFileSync('/proc/sys/kernel/hostname', 'utf8').trim().slice(0, 28)
  } catch {
    return ''
  }
}

/** Last sync/backup facts, kept in chat-vault.json so a panel open is cheap. */
function facts() {
  const state = readState()
  return {
    lastSyncAt: typeof state.lastSyncAt === 'number' ? state.lastSyncAt : undefined,
    cloudCount: typeof state.cloudCount === 'number' ? state.cloudCount : undefined,
    lastBackupAt: typeof state.lastBackupAt === 'number' ? state.lastBackupAt : undefined,
  }
}

function payload(locale) {
  const english = en(locale)
  const sessions = scanSessions()
  const backups = listBackups()
  const config = readConfig()
  const state = facts()

  const items = backups.slice(0, MAX_ROWS).map((backup) => {
    const when = relativeTime(backup.at)
    const parts = []
    if (typeof backup.sessions === 'number') {
      parts.push(english ? `${backup.sessions} chats` : `${backup.sessions} 条对话`)
    }
    parts.push(humanBytes(backup.bytes))
    if (backup.attachments) parts.push(english ? 'with files' : '含附件')
    return {
      title: when === undefined ? backup.name : when,
      subtitle: parts.join(' · '),
      icon: 'archive',
      action: { id: 'restore', args: { name: backup.name } },
    }
  })

  const memory = readMemory()
  const remembered = listFacts(memory)
  const memoryItems = remembered.slice(0, MAX_ROWS * 2).map((fact) => {
    const when = relativeTime(fact.createdAt)
    const parts = [when]
    const cwd = fact.source?.cwd
    if (typeof cwd === 'string' && cwd !== '') parts.push(path.basename(cwd).slice(0, 16))
    return {
      title: fact.title ?? fact.text.slice(0, 40),
      subtitle: parts.filter(Boolean).join(' · '),
      trailing: english ? 'forget' : '忘掉',
      icon: 'pin',
      action: { id: 'forget', args: { id: fact.id } },
    }
  })

  const cloud =
    config === undefined
      ? english
        ? 'not logged in'
        : '未登录'
      : state.cloudCount === undefined
        ? english
          ? 'logged in'
          : '已登录'
        : String(state.cloudCount)

  return {
    local: String(sessions.length),
    cloud,
    status: config === undefined ? (english ? 'off' : '未登录') : relativeTime(state.lastSyncAt) ?? (english ? 'ready' : '待同步'),
    items,
    memory: String(remembered.length),
    memoryItems,
    memoryHint:
      remembered.length === 0
        ? english
          ? 'Nothing remembered yet: long-press a message and tap “Remember this”.'
          : '还没有记住任何信息：长按一条消息，点「记住这条」。'
        : english
          ? `Injected into every new chat through ${instructionFile()}`
          : `会注入到每个新对话（${instructionFile()}）`,
    login: config !== undefined,
    where:
      config === undefined
        ? english
          ? 'Tap “Log in” and paste the command in the terminal once.'
          : '点「登录网盘」，把命令粘到终端里跑一次就行（密码不会进聊天记录）。'
        : `${config.url}/${config.dir}`,
  }
}

function view(caps) {
  const english = en(caps?.locale)
  return {
    type: 'stack',
    title: english ? 'Chat Vault' : '对话随身带',
    children: [
      {
        type: 'row',
        children: [
          { type: 'metric', label: english ? 'Here' : '本机对话', value: { $: 'data.local' } },
          { type: 'metric', label: english ? 'In cloud' : '云端对话', value: { $: 'data.cloud' } },
          { type: 'metric', label: english ? 'Sync' : '云同步', value: { $: 'data.status' } },
          { type: 'metric', label: english ? 'Memory' : '重点记忆', value: { $: 'data.memory' }, tone: 'info' },
        ],
      },
      { type: 'callout', tone: 'info', text: { $: 'data.where' } },
      { type: 'list', items: { $: 'data.items' } },
      { type: 'text', text: english ? 'Pinned memory' : '重点记忆（长按消息即可记住一条）' },
      { type: 'list', items: { $: 'data.memoryItems' } },
      { type: 'text', tone: 'muted', text: { $: 'data.memoryHint' } },
      {
        type: 'actions',
        items: [
          { label: english ? 'Sync now' : '立即同步', action: 'sync', style: 'primary' },
          { label: english ? 'Back up' : '立即备份', action: 'backup' },
          { label: english ? 'With files' : '带附件备份', action: 'backup-all' },
          { label: english ? 'Log in' : '登录网盘', action: 'login' },
        ],
      },
      { type: 'text', tone: 'muted', text: english ? `Backups: ${backupRoot()}` : `备份在：${backupRoot()}` },
    ],
  }
}

function accountPayload(locale) {
  const english = en(locale)
  const view = summary()
  const state = readState()
  const at = typeof state.accountAt === 'number' ? state.accountAt : undefined
  const items = view.providers.map((provider) => ({
    title: provider.name,
    subtitle: `${provider.baseURL}${provider.keyRef === '' ? '' : ` · ${provider.keyRef}`}`,
    trailing: english ? `${provider.models} models` : `${provider.models} 个模型`,
    icon: provider.id === 'workbuddy' ? 'cloud' : 'model',
  }))
  return {
    providers: String(view.providers.length),
    models: String(view.models),
    uploaded: relativeTime(at) ?? (english ? 'never' : '还没上传'),
    defaultModel: view.defaultModel === '' ? (english ? 'none' : '未设置') : view.defaultModel,
    items,
    note:
      view.providers.some((provider) => provider.id === 'workbuddy')
        ? english
          ? 'WorkBuddy needs its console app on this phone (127.0.0.1:7863). Transfer copies the key, account id and the plugin itself.'
          : 'WorkBuddy 靠手机上的控制台 App（127.0.0.1:7863）。这里会把 Key、账号和插件本身一起搬过去；那台设备装不了这个 Android App 的话，换用千问/DeepSeek 即可。'
        : english
          ? 'Providers, keys and the default model travel together.'
          : '供应商、Key 和默认模型一起搬。',
  }
}

function modelsView(caps) {
  const english = en(caps?.locale)
  return {
    type: 'stack',
    title: english ? 'Model accounts' : '模型账号',
    children: [
      {
        type: 'row',
        children: [
          { type: 'metric', label: english ? 'Providers' : '供应商', value: { $: 'data.providers' } },
          { type: 'metric', label: english ? 'Models' : '模型', value: { $: 'data.models' } },
          { type: 'metric', label: english ? 'Uploaded' : '最近上传', value: { $: 'data.uploaded' } },
        ],
      },
      { type: 'callout', tone: 'info', text: { $: 'data.note' } },
      { type: 'list', items: { $: 'data.items' } },
      {
        type: 'actions',
        items: [
          { label: english ? 'Upload all' : '上传配置', action: 'account-push', style: 'primary' },
          { label: english ? 'Restore' : '从云端恢复', action: 'account-pull' },
          { label: english ? 'Install cmd' : '装插件命令', action: 'account-script' },
          { label: english ? 'Test gateway' : '测网关', action: 'account-ping' },
        ],
      },
      { type: 'text', tone: 'muted', text: { $: 'data.defaultModel' } },
    ],
  }
}

export function registerVault(ctx, dshGo) {
  let syncing = false

  // 引擎启动时把注入块对齐一次：App 更新覆盖过文件、或者记忆是别的设备同步来的，
  // 这里都能补回去。没有记忆时不碰文件。
  try {
    if (listFacts(readMemory()).length > 0) applyInstructionBlock()
  } catch {}

  /** Upload quietly after a backup; failures stay silent (the panel shows it). */
  function autoUpload() {
    const config = readConfig()
    if (config === undefined || config.auto !== true || syncing) return
    syncing = true
    syncUp(config)
      .then((done) => writeState({ lastSyncAt: Date.now(), cloudCount: done.remote }))
      .catch(() => {})
      .finally(() => {
        syncing = false
      })
  }

    /* ── panel ────────────────────────────────────────────────────────── */
    dshGo.panel(PANEL, {
      view: (_scope, caps) => view(caps),
      data: (_scope, emit, caps) => {
        emit(payload(caps?.locale))
        return () => {}
      },
      actions: {
        sync: (_scope, event) => {
          const english = en(event?.locale)
          const config = readConfig()
          if (config === undefined) {
            return { copy: LOGIN_COMMAND, toast: english ? 'Log in first' : '先登录一次网盘' }
          }
          return {
            pending: { label: english ? 'Syncing' : '正在同步', timeoutMs: 60_000 },
            result: async () => {
              const done = await syncBoth(config)
              const memory = await syncMemory(config).catch(() => undefined)
              const at = Date.now()
              writeState({ lastSyncAt: at, cloudCount: done.up.remote })
              const pulled = done.down.downloaded
              const pushed = done.up.uploaded
              const added = memory?.added ?? 0
              return {
                patch: payload(event?.locale),
                toast: english
                  ? added > 0
                    ? `Pulled ${pulled + added}, pushed ${pushed}`
                    : `Pulled ${pulled}, pushed ${pushed}`
                  : added > 0
                    ? `收 ${pulled + added} 条，发 ${pushed} 条`
                    : pulled + pushed === 0
                      ? '已经是最新的'
                      : `收 ${pulled} 条，发 ${pushed} 条`,
              }
            },
          }
        },
        forget: (_scope, event) => {
          const english = en(event?.locale)
          const id = typeof event?.value?.id === 'string' ? event.value.id : undefined
          if (id === undefined) return { toast: english ? 'Nothing picked' : '没选到要忘掉的那条' }
          const done = forget(id)
          return { refresh: true, toast: done ? (english ? 'Forgotten' : '已忘掉这条') : english ? 'Already gone' : '这条本来就不在' }
        },
        backup: (_scope, event) => {
          const english = en(event?.locale)
          try {
            const done = createBackup({ device: deviceName() })
            autoUpload()
            return {
              refresh: true,
              toast: english ? `Backed up ${done.sessions} chats` : `已备份 ${done.sessions} 条对话`,
            }
          } catch (error) {
            const text = String(error?.message ?? '')
            return {
              toast: english ? 'Nothing to back up yet' : text.includes('还没有') ? text : '备份没成功，请再试一次',
            }
          }
        },
        'backup-all': (_scope, event) => {
          const english = en(event?.locale)
          return {
            pending: { label: english ? 'Backing up' : '正在备份', timeoutMs: 60_000 },
            result: async () => {
              const done = createBackup({ attachments: true, device: deviceName() })
              return {
                patch: payload(event?.locale),
                toast: english
                  ? `Backed up ${done.sessions} chats with files`
                  : `已备份 ${done.sessions} 条对话（含附件）`,
              }
            },
          }
        },
        login: (_scope, event) => {
          const english = en(event?.locale)
          const config = readConfig()
          if (config !== undefined) {
            return {
              copy: LOGIN_COMMAND,
              toast: english ? 'Already logged in' : `已登录：${config.user}（换账号就重跑这条命令）`,
            }
          }
          return { copy: LOGIN_COMMAND, toast: english ? 'Paste it in the terminal' : '命令已复制，粘到终端里跑一次' }
        },
        restore: (_scope, event) => {
          const english = en(event?.locale)
          const name = typeof event?.value?.name === 'string' ? event.value.name : undefined
          if (name === undefined) return { toast: english ? 'No backup picked' : '没选到备份' }
          try {
            const done = restoreBackup(name)
            if (done.restored === 0 && done.kept > 0) {
              return { refresh: true, toast: english ? 'Already on this phone' : '这些对话本来就在本机' }
            }
            if (done.restored === 0) return { toast: english ? 'Backup has no chats' : '这个备份里没有对话' }
            return {
              refresh: true,
              toast: english
                ? `Merged ${done.restored} chats`
                : `已合并 ${done.restored} 条对话，回列表刷新`,
            }
          } catch (error) {
            const text = String(error?.message ?? '')
            return { toast: english ? 'Restore failed' : text.includes('备份') ? text : '恢复没成功，请再试一次' }
          }
        },
      },
    })

    /* ── panel: model / account transfer ─────────────────────────────── */
    dshGo.panel('models', {
      view: (_scope, caps) => modelsView(caps),
      data: (_scope, emit, caps) => {
        emit(accountPayload(caps?.locale))
        return () => {}
      },
      actions: {
        'account-push': (_scope, event) => {
          const english = en(event?.locale)
          const config = readConfig()
          if (config === undefined) return { copy: LOGIN_COMMAND, toast: english ? 'Log in first' : '先登录一次网盘' }
          return {
            pending: { label: english ? 'Uploading' : '正在上传', timeoutMs: 60_000 },
            result: async () => {
              const bundle = await uploadAccount(config)
              writeState({ accountAt: Date.now() })
              return {
                patch: accountPayload(event?.locale),
                toast: english
                  ? `Uploaded ${bundle.plugins.length} plugins`
                  : `已上传 ${summary().providers.length} 个供应商和 ${bundle.plugins.length} 个插件`,
              }
            },
          }
        },
        'account-pull': (_scope, event) => {
          const english = en(event?.locale)
          const config = readConfig()
          if (config === undefined) return { copy: LOGIN_COMMAND, toast: english ? 'Log in first' : '先登录一次网盘' }
          return {
            pending: { label: english ? 'Restoring' : '正在恢复', timeoutMs: 60_000 },
            result: async () => {
              const done = await restoreAccount(config)
              const result = { patch: accountPayload(event?.locale) }
              if (done.script !== undefined) result.copy = `sh "${done.script}"`
              result.toast = english
                ? `Wrote ${done.written.length} files, command copied`
                : `写入 ${done.written.length} 个文件，安装命令已复制`
              return result
            },
          }
        },
        'account-ping': (_scope, event) => {
          const english = en(event?.locale)
          return {
            pending: { label: english ? 'Testing' : '正在探测', timeoutMs: 15_000 },
            result: async () => {
              const ping = await pingGateway()
              if (ping.ok === true) {
                return {
                  toast: english
                    ? `Gateway up, ${ping.models ?? '?'} models`
                    : `网关通了 · ${ping.models ?? '?'} 个模型 · ${ping.base}`,
                }
              }
              const reason =
                ping.reason === 'unreachable'
                  ? english
                    ? 'unreachable'
                    : '连不上，控制台没开或端口不对'
                  : ping.reason === 'key'
                    ? english
                      ? 'API key rejected'
                      : 'Key 不对'
                    : english
                      ? 'not configured'
                      : '这台还没配 WorkBuddy'
              return { toast: english ? `Gateway: ${reason}` : `网关：${reason}`.slice(0, 40) }
            },
          }
        },
        'account-script': (_scope, event) => {
          const english = en(event?.locale)
          return {
            copy: `sh "${installScript()}"`,
            toast: english ? 'Command copied' : '安装命令已复制',
          }
        },
      },
    })

    /* ── message menu: remember this one message ──────────────────────── */
    dshGo.on('remember', (scope, event) => {
      const english = en(event?.locale)
      const text = typeof scope?.message === 'string' ? scope.message : ''
      if (text.trim() === '') return { toast: english ? 'Nothing to remember' : '这条消息里没有文字' }
      try {
        const fact = remember(text, {
          sessionId: typeof scope?.sessionId === 'string' ? scope.sessionId : undefined,
          messageId: typeof scope?.messageId === 'string' ? scope.messageId : undefined,
        })
        return { toast: english ? `Remembered: ${fact.title}`.slice(0, 40) : `已记住：${fact.title}`.slice(0, 40) }
      } catch {
        return { toast: english ? 'Could not remember that' : '这条没记住，再试一次' }
      }
    })

    /* ── session menu: back up just this conversation ─────────────────── */
    dshGo.on('save-one', (scope, event) => {
      const english = en(event?.locale)
      const sessionId = typeof scope?.sessionId === 'string' ? scope.sessionId : undefined
      if (sessionId === undefined) return { toast: english ? 'Open a chat first' : '先打开一条对话' }
      try {
        createBackup({ sessionId, device: deviceName() })
        autoUpload()
        return { toast: english ? 'This chat is backed up' : '这条对话已备份' }
      } catch {
        return { toast: english ? 'Backup failed' : '备份没成功，请再试一次' }
      }
    })
  }
