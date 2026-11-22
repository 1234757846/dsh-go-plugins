// Smoke test: mount the plugin with a fake ctx.dshGo and render every panel,
// the strip and the safe actions. Catches "view throws" bugs that a manifest
// checker cannot see (for example a missing import).
//
//   node test/render.mjs
import { apply } from '../lib/index.js'

const panels = {}
const strips = {}
const handlers = {}
const ctx = {
  inject: (deps, fn) => fn(ctx),
  dshGo: {
    on: (id, fn) => {
      handlers[id] = fn
    },
    strip: (id, fn) => {
      strips[id] = fn
    },
    panel: (id, spec) => {
      panels[id] = spec
    },
  },
}

const caps = {
  protocol: 1,
  app: '1.3.0',
  locale: 'zh-CN',
  surfaces: ['features', 'session.tab', 'chat.panel'],
  components: 2,
}

let failures = 0
const fail = (what, error) => {
  failures += 1
  console.log(`✗ ${what}: ${error?.message ?? error}`)
}
const ok = (what, detail) => console.log(`✓ ${what}${detail === undefined ? '' : ` · ${detail}`}`)

apply(ctx)

if (Object.keys(panels).length === 0) fail('注册', '没有任何面板')
if (Object.keys(strips).length === 0) fail('注册', '没有状态条')

for (const [id, spec] of Object.entries(panels)) {
  try {
    const view = spec.view({}, caps)
    const bytes = JSON.stringify(view).length
    if (bytes > 32768) throw new Error(`视图 ${bytes} 字节，超过 32 KiB`)
    ok(`面板 ${id} 视图`, `${bytes} 字节`)
  } catch (error) {
    fail(`面板 ${id} 视图`, error)
  }
  try {
    const box = {}
    const dispose = spec.data({}, (data) => {
      box.value = data
    }, caps)
    if (box.value === undefined) throw new Error('没有推数据')
    const bytes = JSON.stringify(box.value).length
    if (bytes > 32768) throw new Error(`数据 ${bytes} 字节，超过 32 KiB`)
    ok(`面板 ${id} 数据`, `${Object.keys(box.value).length} 个字段`)
    if (typeof dispose === 'function') dispose()
  } catch (error) {
    fail(`面板 ${id} 数据`, error)
  }
}

for (const [id, fn] of Object.entries(strips)) {
  try {
    const box = {}
    const dispose = fn({}, (data) => {
      Object.assign(box, data)
    }, caps)
    if (typeof box.text !== 'string' || box.text === '') throw new Error('状态条没有文字')
    if ([...box.text].length > 24) throw new Error(`状态条 ${[...box.text].length} 字，超过 24 字`)
    ok(`状态条 ${id}`, box.text)
    if (typeof dispose === 'function') dispose()
  } catch (error) {
    fail(`状态条 ${id}`, error)
  }
}

// Actions that never touch the network or the session store.
const safe = [
  ['login', (action, event) => panels.vault.actions[action]({}, event)],
]

for (const [action, call] of safe) {
  try {
    call(action, { locale: 'zh-CN' })
    ok(`动作 ${action}`)
  } catch (error) {
    fail(`动作 ${action}`, error)
  }
}

if (handlers['save-one'] !== undefined) {
  try {
    const result = handlers['save-one']({}, { locale: 'zh-CN' })
    if (result === undefined) throw new Error('没有返回效果')
    ok('对话菜单 save-one')
  } catch (error) {
    fail('对话菜单 save-one', error)
  }
}

if (failures > 0) {
  console.log(`\n${failures} 项失败`)
  process.exit(1)
}
console.log('\n全部通过')
