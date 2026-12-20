import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync, readFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply, authFileLocation, gatewayKey } from '../lib/dshgo.js'
import { locateProfile, readApplied, sync, toConfigModel } from '../lib/dshgo-config.js'
import { apiKeyAccount, saveAccount } from '../lib/auth.js'
import { SITES } from '../lib/sites.js'

function tempHome() {
  const dir = mkdtempSync(join(tmpdir(), 'wb-dshgo-'))
  return { dir, env: { ...process.env, DSH_HOME: dir, WORKBUDDY_DIRECT_PORT: '17876' }, cleanup: () => rmSync(dir, { recursive: true, force: true }) }
}

function fakeCtx() {
  const effects = []
  const panels = new Map()
  const strips = new Map()
  const events = new Map()
  const ctx = {
    effect(fn) { effects.push(fn()); return () => {} },
    inject(_deps, cb) { cb({ dshGo }) },
  }
  const dshGo = {
    on(id, fn) { events.set(id, fn) },
    strip(id, fn) { strips.set(id, fn) },
    panel(id, def) { panels.set(id, def) },
  }
  return { ctx, effects, panels, strips, events }
}

test('DSHGO config: model entries map efforts and prefix the international route', () => {
  const cn = toConfigModel('workbuddy', {
    id: 'glm-5.3', name: 'GLM-5.3', contextWindow: 1000000, maxOutputTokens: 65536,
    images: true, efforts: ['none', 'low', 'high', 'max'],
  })
  assert.equal(cn.id, 'glm-5.3')
  assert.deepEqual(cn.input, ['text', 'image'])
  assert.deepEqual(cn.reasoningEfforts, { off: null, low: 'low', high: 'high', max: 'max' })
  assert.equal(cn.maxTokens, 65536)

  const ai = toConfigModel('workbuddy-ai', {
    id: 'gpt-5.5', name: 'GPT-5.5', contextWindow: 1000000, images: false, efforts: [],
  })
  assert.equal(ai.id, 'workbuddy-ai/gpt-5.5')
  assert.deepEqual(ai.input, ['text'])
  assert.equal(ai.reasoningEfforts, undefined)
})

test('DSHGO config: sync writes both routes into the profile patch', () => {
  const tmp = tempHome()
  try {
    const profile = locateProfile(tmp.env)
    mkdirSync(join(profile.file, '..'), { recursive: true })
    writeFileSync(profile.file, '# keep me\n[]\n', 'utf8')
    const before = readApplied(tmp.env)
    assert.equal(before.exists, true)
    const outcome = sync({
      workbuddy: [{ id: 'glm-5.3', name: 'GLM-5.3', contextWindow: 1000000, images: true, efforts: [] }],
      'workbuddy-ai': [{ id: 'gpt-5.5', name: 'GPT-5.5', contextWindow: 1000000, images: false, efforts: [] }],
    }, 'http://127.0.0.1:7876/v1', tmp.env)
    assert.equal(outcome.total, 2)
    assert.equal(outcome.profile, profile.name)
    const after = readApplied(tmp.env)
    assert.deepEqual(after.routes.workbuddy, ['glm-5.3'])
    assert.deepEqual(after.routes['workbuddy-ai'], ['workbuddy-ai/gpt-5.5'])
    assert.equal(after.baseURL, 'http://127.0.0.1:7876/v1')
    const text = readFileSync(profile.file, 'utf8')
    assert.match(text, /# keep me/)
    assert.match(text, /apiKeyEnv: WORKBUDDY_API_KEY/)
  } finally {
    tmp.cleanup()
  }
})

test('DSHGO plugin: manifest entry registers panel, strip and gateway', async () => {
  const tmp = tempHome()
  const fake = fakeCtx()
  assert.equal(authFileLocation(tmp.env), join(tmp.dir, 'workbuddy', 'auth.json'))
  const saved = { ...process.env }
  try {
    Object.assign(process.env, tmp.env)
    const second = fakeCtx()
    apply(second.ctx)
    assert.ok(second.panels.has('workbuddy'))
    assert.ok(second.strips.has('wb-direct'))
    assert.ok(second.events.has('open'))

    const panel = second.panels.get('workbuddy')
    const view = panel.view({}, { locale: 'zh' })
    assert.equal(view.type, 'stack')
    const actions = view.children.flatMap((c) => c.items ?? []).map((a) => a.action)
    assert.ok(actions.includes('login-cn'))
    assert.ok(actions.includes('login-ai'))
    assert.ok(actions.includes('open-cn'))
    assert.ok(actions.includes('open-ai'))
    assert.ok(actions.includes('sync'))

    // No link before a sign-in has been started.
    assert.match(panel.actions['open-cn']().toast, /Sign in CN|登录国内版/)
    assert.match(panel.actions['open-ai']().toast, /Sign in AI|登录国际版/)

    // The gateway starts asynchronously through ctx.effect.
    const started = await Promise.race([
      new Promise((resolve) => setTimeout(() => resolve(false), 2000)),
      (async () => {
        for (let i = 0; i < 40; i++) {
          try {
            const res = await fetch('http://127.0.0.1:17876/health')
            if (res.ok) return true
          } catch {}
          await new Promise((r) => setTimeout(r, 25))
        }
        return false
      })(),
    ])
    assert.equal(started, true, 'gateway /health responds')
    for (const cleanup of second.effects) cleanup()
  } finally {
    for (const key of Object.keys(process.env)) {
      if (!(key in saved)) delete process.env[key]
    }
    Object.assign(process.env, saved)
    tmp.cleanup()
  }
})

test('DSHGO gateway key: env wins over credentials file', () => {
  const tmp = tempHome()
  try {
    assert.equal(gatewayKey({ WORKBUDDY_API_KEY: 'env-key' }), 'env-key')
    assert.equal(gatewayKey({ WORKBUDDY_GATEWAY_KEY: 'gw-key', WORKBUDDY_API_KEY: 'env-key' }), 'gw-key')
  } finally {
    tmp.cleanup()
  }
})
