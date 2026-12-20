import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startMockWorkBuddy, readSse } from './helpers/mock.js'
import { SITES } from '../lib/sites.js'
import { browserSignIn } from '../lib/auth.js'
import { stateFileFor } from '../lib/store.js'
import { createCatalog } from '../lib/catalog.js'
import { WorkBuddyAdapter } from '../lib/index.js'

const WORKBUDDY = SITES.workbuddy
const WORKBUDDY_AI = SITES['workbuddy-ai']

async function withAdapter(run, { chat } = {}) {
  const mock = await startMockWorkBuddy(chat ? { chat } : {})
  const dir = mkdtempSync(join(tmpdir(), 'wb-adapter-'))
  const authFile = join(dir, 'auth.json')
  const stateFile = stateFileFor(authFile)
  await browserSignIn(WORKBUDDY, { authFile, fetchImpl: mock.fetchImpl, env: {}, pollMs: 5, timeoutMs: 5000 })
  const catalog = createCatalog({ authFile, env: {}, fetchImpl: mock.fetchImpl })
  const adapter = new WorkBuddyAdapter({
    authFile, stateFile, catalog, env: {}, fetchImpl: mock.fetchImpl, timeoutMs: 10000, hideHarnessName: true,
  })
  try {
    await run({ mock, adapter, authFile, stateFile, catalog, dir })
  } finally {
    await mock.close()
    rmSync(dir, { recursive: true, force: true })
  }
}

test('adapter: providerInfo, listModels and resolveModel expose the live catalog', async () => {
  await withAdapter(async ({ adapter }) => {
    assert.deepEqual(adapter.providerInfo('workbuddy'), { id: 'workbuddy', name: 'WorkBuddy（国内版）' })
    assert.deepEqual(adapter.providerInfo('workbuddy-ai'), { id: 'workbuddy-ai', name: 'WorkBuddy AI（国际版）' })

    const models = await adapter.listModels('workbuddy')
    assert.deepEqual(models.map((m) => m.id), ['glm-5.3', 'deepseek-v4.1-flash', 'deepseek-v4.1-flash-sg'])
    assert.ok(models.every((m) => m.provider === 'workbuddy'))

    const glm = await adapter.resolveModel('workbuddy', 'glm-5.3')
    assert.equal(glm.provider, 'workbuddy')
    assert.equal(glm.id, 'glm-5.3')
    assert.equal(glm.name, 'GLM-5.3')
    assert.deepEqual(glm.inputModalities, ['text', 'image'])
    assert.deepEqual(glm.context, { contextWindow: 1000000 })
    assert.equal(glm.defaultMaxTokens, 65536)
    assert.deepEqual(glm.reasoning.efforts.map((e) => e.id), ['none', 'low', 'high', 'max'])
    assert.equal(glm.reasoning.efforts[0].name, 'Off')
    assert.equal(glm.reasoning.defaultEffort, 'high')

    // Unknown models resolve with bare metadata and no reasoning block.
    const bare = await adapter.resolveModel('workbuddy', 'some-new-model')
    assert.equal(bare.id, 'some-new-model')
    assert.equal(bare.reasoning, undefined)
    assert.equal(bare.context, undefined)

    await assert.rejects(adapter.resolveModel('nope', 'x'), (error) => error.code === 'NO_ADAPTER')
  })
})

test('adapter: stream converts GenerateOptions, rewrites the prompt and maps SSE to chunks', async () => {
  await withAdapter(async ({ adapter, mock }) => {
    const options = {
      provider: 'workbuddy',
      model: 'glm-5.3',
      reasoningEffort: 'high',
      maxTokens: 2048,
      system: 'You are DeepSeek Harness, a coding agent running in the terminal.',
      messages: [{ role: 'user', content: [{ type: 'text', text: '你好' }] }],
      tools: [
        { name: 'mcp.fs/read', description: 'Read a file with DeepSeek Harness', parameters: { type: 'object', properties: { path: { type: 'string' } } } },
      ],
    }
    const chunks = []
    for await (const chunk of adapter.stream(options)) chunks.push(chunk)

    const sent = mock.state.chats.at(-1)
    assert.equal(sent.body.model, 'glm-5.3')
    assert.equal(sent.body.stream, true)
    assert.equal(sent.body.max_tokens, 2048)
    assert.equal(sent.body.reasoning_effort, 'high')
    assert.equal(sent.body.messages[0].role, 'system')
    assert.ok(!/DeepSeek Harness/i.test(JSON.stringify(sent.body)), 'harness name hidden from the prompt')
    assert.equal(sent.body.tools[0].function.name, 'mcp_fs_read')

    const text = chunks.filter((c) => c.type === 'text-delta').map((c) => c.text).join('')
    assert.equal(text, '你好，我是 WorkBuddy。')
    const reasoning = chunks.filter((c) => c.type === 'reasoning-delta').map((c) => c.text).join('')
    assert.equal(reasoning, '思考中…')
    assert.ok(chunks.some((c) => c.type === 'usage'))
    const finish = chunks.at(-1)
    assert.equal(finish.type, 'finish')
    assert.deepEqual(finish.reason, { kind: 'stop' })
    assert.deepEqual(finish.replayState, { response: { extraFields: { reasoning_signature: 'sig-1', nested: { a: 1 } } } })
  })
})

test('adapter: default effort is dropped for tiny maxTokens budgets', async () => {
  await withAdapter(async ({ adapter, mock }) => {
    const chunks = []
    for await (const chunk of adapter.stream({
      provider: 'workbuddy',
      model: 'deepseek-v4.1-flash',
      reasoningEffort: 'high', // the model's defaultEffort
      maxTokens: 512,
      messages: [{ role: 'user', content: [{ type: 'text', text: 'title?' }] }],
    })) chunks.push(chunk)
    const body = mock.state.chats.at(-1).body
    assert.equal(body.max_tokens, 512)
    assert.equal(body.reasoning_effort, undefined)

    // An explicit non-default effort is still sent.
    for await (const _ of adapter.stream({
      provider: 'workbuddy',
      model: 'deepseek-v4.1-flash',
      reasoningEffort: 'low',
      maxTokens: 512,
      messages: [{ role: 'user', content: [{ type: 'text', text: 'title?' }] }],
    })) { /* drain */ }
    assert.equal(mock.state.chats.at(-1).body.reasoning_effort, 'low')
  })
})

test('adapter: tool calls stream back with original names and tool-calls finish', async () => {
  await withAdapter(async ({ adapter, mock }) => {
    const chunks = []
    for await (const chunk of adapter.stream({
      provider: 'workbuddy',
      model: 'glm-5.3',
      maxTokens: 1024,
      messages: [{ role: 'user', content: [{ type: 'text', text: 'read a file' }] }],
      tools: [{ name: 'mcp.fs/read', description: 'read', parameters: { type: 'object', properties: {} } }],
    })) chunks.push(chunk)

    assert.equal(mock.state.chats.at(-1).body.tools[0].function.name, 'mcp_fs_read')
    const deltas = chunks.filter((c) => c.type === 'tool-call-delta')
    assert.ok(deltas.length >= 1)
    assert.ok(deltas.every((d) => d.name === undefined || d.name === 'mcp.fs/read'))
    const end = chunks.find((c) => c.type === 'block-end' && c.block.type === 'tool-call')
    assert.equal(end.block.name, 'mcp.fs/read')
    assert.equal(end.block.arguments, '{"path":"README.md"}')
    assert.equal(chunks.at(-1).reason.kind, 'tool-calls')
  }, {
    chat: ({ res }) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      const send = (v) => res.write(`data: ${JSON.stringify(v)}\n\n`)
      send({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_abc', function: { name: 'mcp_fs_read', arguments: '{"path":' } }] } }] })
      send({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '"README.md"}' } }] } }] })
      send({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] })
      send({ choices: [], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } })
      res.write('data: [DONE]\n\n')
      res.end()
    },
  })
})

test('adapter: a stop with no content is reported as EMPTY_RESPONSE', async () => {
  await withAdapter(async ({ adapter }) => {
    const chunks = []
    for await (const chunk of adapter.stream({
      provider: 'workbuddy',
      model: 'glm-5.3',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    })) chunks.push(chunk)
    const finish = chunks.at(-1)
    assert.equal(finish.type, 'finish')
    assert.equal(finish.reason.kind, 'error')
    assert.equal(finish.reason.failure.code, 'EMPTY_RESPONSE')
  }, {
    chat: ({ res }) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n`)
      res.write('data: [DONE]\n\n')
      res.end()
    },
  })
})

test('adapter: errors surface as LlmError with stable codes', async () => {
  await withAdapter(async ({ adapter, authFile, stateFile, catalog, mock }) => {
    const chunks = []
    for await (const chunk of adapter.stream({
      provider: 'workbuddy',
      model: 'glm-5.3',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    })) chunks.push(chunk)
    assert.equal(chunks.at(-1).type, 'finish')

    // Signed out on the international build -> ACCOUNT_SIGN_IN_REQUIRED.
    await assert.rejects(async () => {
      for await (const _ of adapter.stream({
        provider: 'workbuddy-ai',
        model: 'gpt-5.5',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      })) { /* drain */ }
    }, (error) => {
      assert.equal(error.name, 'LlmError')
      assert.equal(error.code, 'ACCOUNT_SIGN_IN_REQUIRED')
      assert.match(error.message, /dsh-workbuddy login --site workbuddy-ai/)
      return true
    })

    // Unknown route -> NO_ADAPTER.
    await assert.rejects(async () => {
      for await (const _ of adapter.stream({
        provider: 'other',
        model: 'x',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      })) { /* drain */ }
    }, (error) => error.code === 'NO_ADAPTER')

    // An in-band error envelope on the HTTP request maps to INVALID_REQUEST /
    // AUTH etc.
    const failing = new WorkBuddyAdapter({
      authFile, stateFile, catalog, env: {},
      fetchImpl: async () => new Response(JSON.stringify({ code: 42900, msg: 'rate limit exceeded' }), { status: 429, headers: { 'Content-Type': 'application/json' } }),
      timeoutMs: 5000,
    })
    await assert.rejects(async () => {
      for await (const _ of failing.stream({
        provider: 'workbuddy',
        model: 'glm-5.3',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      })) { /* drain */ }
    }, (error) => {
      assert.equal(error.name, 'LlmError')
      assert.equal(error.code, 'RATE_LIMIT')
      assert.equal(error.failure?.status ?? error.status, 429)
      return true
    })
  })
})

test('readSse helper sanity: mock events parse', () => {
  assert.deepEqual(readSse('data: {"a":1}\n\ndata: [DONE]\n\n'), ['{"a":1}', '[DONE]'])
})
