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
import { createGateway } from '../lib/gateway.js'

const WORKBUDDY = SITES.workbuddy
const WORKBUDDY_AI = SITES['workbuddy-ai']

async function withGateway(run, { chat, apiKey = 'gw-secret', signInAi = true } = {}) {
  const mock = await startMockWorkBuddy(chat ? { chat } : {})
  const dir = mkdtempSync(join(tmpdir(), 'wb-gateway-'))
  const authFile = join(dir, 'auth.json')
  const stateFile = stateFileFor(authFile)
  await browserSignIn(WORKBUDDY, { authFile, fetchImpl: mock.fetchImpl, env: {}, pollMs: 5, timeoutMs: 5000 })
  if (signInAi) await browserSignIn(WORKBUDDY_AI, { authFile, fetchImpl: mock.fetchImpl, env: {}, pollMs: 5, timeoutMs: 5000 })
  const catalog = createCatalog({ authFile, env: {}, fetchImpl: mock.fetchImpl })
  const gateway = createGateway({
    authFile, stateFile, catalog, env: {}, fetchImpl: mock.fetchImpl,
    timeoutMs: 10000, hideHarnessName: true, apiKey, defaultProvider: 'workbuddy',
  })
  const info = await gateway.listen({ host: '127.0.0.1', port: 0 })
  try {
    await run({ mock, gateway, info, baseUrl: info.url, authFile, stateFile, catalog })
  } finally {
    await gateway.close()
    await mock.close()
    rmSync(dir, { recursive: true, force: true })
  }
}

const authHeaders = (key = 'gw-secret') => ({ Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' })

test('gateway: /v1/models requires the key and lists both builds', async () => {
  await withGateway(async ({ baseUrl }) => {
    const denied = await fetch(`${baseUrl}/v1/models`)
    assert.equal(denied.status, 401)
    const body = await denied.json()
    assert.equal(body.error.type, 'authentication_error')

    const res = await fetch(`${baseUrl}/v1/models`, { headers: authHeaders() })
    assert.equal(res.status, 200)
    const list = await res.json()
    assert.equal(list.object, 'list')
    const ids = list.data.map((m) => m.id)
    assert.ok(ids.includes('glm-5.3'))
    assert.ok(ids.includes('workbuddy-ai/glm-5.3'))
    assert.ok(!ids.includes('workbuddy/glm-5.3'), 'default provider models are bare')
    const ai = list.data.find((m) => m.id === 'workbuddy-ai/glm-5.3')
    assert.equal(ai.owned_by, 'workbuddy-ai')

    const one = await fetch(`${baseUrl}/v1/models/workbuddy-ai/glm-5.3`, { headers: authHeaders() })
    assert.equal(one.status, 200)
    assert.equal((await one.json()).id, 'workbuddy-ai/glm-5.3')
  })
})

test('gateway: non-streaming chat completion returns an OpenAI response', async () => {
  await withGateway(async ({ baseUrl, mock }) => {
    const res = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({ model: 'glm-5.3', messages: [{ role: 'user', content: '你好' }], max_tokens: 512 }),
    })
    assert.equal(res.status, 200)
    const body = await res.json()
    assert.equal(body.object, 'chat.completion')
    assert.match(body.id, /^chatcmpl-/)
    assert.equal(body.model, 'glm-5.3')
    const choice = body.choices[0]
    assert.equal(choice.finish_reason, 'stop')
    assert.equal(choice.message.role, 'assistant')
    assert.equal(choice.message.content, '你好，我是 WorkBuddy。')
    assert.equal(choice.message.reasoning_content, '思考中…')
    assert.deepEqual(body.usage, {
      prompt_tokens: 120,
      completion_tokens: 30,
      total_tokens: 150,
      prompt_tokens_details: { cached_tokens: 20 },
    })

    const sent = mock.state.chats.at(-1)
    assert.equal(sent.body.model, 'glm-5.3')
    assert.equal(sent.body.stream, true)
    assert.equal(sent.body.max_tokens, 512)
    assert.equal(sent.body.messages[0].content, '你好')
    assert.match(sent.headers['user-agent'], /^WorkBuddy\//)
  })
})

test('gateway: streaming chat emits OpenAI chunks and [DONE]', async () => {
  await withGateway(async ({ baseUrl }) => {
    const res = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({
        model: 'glm-5.3',
        messages: [{ role: 'user', content: '你好' }],
        stream: true,
        stream_options: { include_usage: true },
      }),
    })
    assert.equal(res.status, 200)
    assert.match(res.headers.get('content-type'), /text\/event-stream/)
    const events = readSse(await res.text())
    assert.equal(events.at(-1), '[DONE]')
    const payloads = events.slice(0, -1).map((e) => JSON.parse(e))
    assert.ok(payloads.every((p) => p.object === 'chat.completion.chunk' && p.model === 'glm-5.3'))
    const content = payloads.map((p) => p.choices?.[0]?.delta?.content ?? '').join('')
    assert.equal(content, '你好，我是 WorkBuddy。')
    const reasoning = payloads.map((p) => p.choices?.[0]?.delta?.reasoning_content ?? '').join('')
    assert.equal(reasoning, '思考中…')
    const finish = payloads.find((p) => p.choices?.[0]?.finish_reason)
    assert.equal(finish.choices[0].finish_reason, 'stop')
    const usage = payloads.at(-1)
    assert.deepEqual(usage.choices, [])
    assert.equal(usage.usage.total_tokens, 150)
  })
})

test('gateway: model prefix selects the international build', async () => {
  await withGateway(async ({ baseUrl, mock }) => {
    const res = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({ model: 'workbuddy-ai/gpt-5.5', messages: [{ role: 'user', content: 'hi' }] }),
    })
    assert.equal(res.status, 200)
    assert.equal((await res.json()).model, 'workbuddy-ai/gpt-5.5')
    assert.equal(mock.state.chats.at(-1).body.model, 'gpt-5.5')
  })
})

test('gateway: tool calls come back assembled with tool_calls finish', async () => {
  const handler = ({ res }) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    const send = (v) => res.write(`data: ${JSON.stringify(v)}\n\n`)
    send({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_1', function: { name: 'read_file', arguments: '{"path":' } }] } }] })
    send({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '"a.txt"}' } }] } }] })
    send({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] })
    send({ choices: [], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } })
    res.write('data: [DONE]\n\n')
    res.end()
  }
  await withGateway(async ({ baseUrl }) => {
    const res = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({
        model: 'glm-5.3',
        messages: [{ role: 'user', content: 'read' }],
        tools: [{ type: 'function', function: { name: 'read_file', description: 'read', parameters: { type: 'object', properties: { path: { type: 'string' } } } } }],
      }),
    })
    assert.equal(res.status, 200)
    const body = await res.json()
    const choice = body.choices[0]
    assert.equal(choice.finish_reason, 'tool_calls')
    assert.equal(choice.message.content, null)
    assert.deepEqual(choice.message.tool_calls, [
      { id: 'call_1', type: 'function', function: { name: 'read_file', arguments: '{"path":"a.txt"}' } },
    ])
  }, { chat: handler })
})

test('gateway: request validation, auth and upstream failures map to OpenAI errors', async () => {
  await withGateway(async ({ baseUrl, authFile }) => {
    // Unsupported reasoning effort -> 400 before any upstream call.
    let res = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({ model: 'deepseek-v4.1-flash', reasoning_effort: 'max', messages: [{ role: 'user', content: 'x' }] }),
    })
    assert.equal(res.status, 400)
    let body = await res.json()
    assert.equal(body.error.code, 'unsupported_reasoning_effort')
    assert.match(body.error.message, /none, low, high/)

    // Empty messages -> 400.
    res = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({ model: 'glm-5.3', messages: [] }),
    })
    assert.equal(res.status, 400)

    // Bad JSON -> 400.
    res = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: authHeaders(),
      body: '{not json',
    })
    assert.equal(res.status, 400)

    // Wrong gateway key -> 401.
    res = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: authHeaders('wrong'),
      body: JSON.stringify({ model: 'glm-5.3', messages: [{ role: 'user', content: 'x' }] }),
    })
    assert.equal(res.status, 401)

    // Remove the international sign-in -> 401 ACCOUNT_SIGN_IN_REQUIRED.
    const { removeAccount } = await import('../lib/auth.js')
    await removeAccount(authFile, 'workbuddy-ai')
    res = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({ model: 'workbuddy-ai/gpt-5.5', messages: [{ role: 'user', content: 'x' }] }),
    })
    assert.equal(res.status, 401)
    body = await res.json()
    assert.equal(body.error.type, 'authentication_error')
    assert.equal(body.error.code, 'ACCOUNT_SIGN_IN_REQUIRED')
    assert.match(body.error.message, /dsh-workbuddy login --site workbuddy-ai/)
  })
})

test('gateway: without an API key it only serves loopback clients', async () => {
  await withGateway(async ({ baseUrl }) => {
    const health = await fetch(`${baseUrl}/health`)
    assert.equal(health.status, 200)
    assert.equal((await health.json()).ok, true)
    const models = await fetch(`${baseUrl}/v1/models`)
    assert.equal(models.status, 200, 'loopback allowed without a key')
  }, { apiKey: '' })
})

test('gateway: upstream 11128 is retried and succeeds transparently', async () => {
  let calls = 0
  const handler = ({ res }) => {
    calls++
    if (calls === 1) {
      res.writeHead(400, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ code: 11128, msg: 'Illegal API invocation from an unapproved channel' }))
      return
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }] })}\n\n`)
    res.write('data: [DONE]\n\n')
    res.end()
  }
  await withGateway(async ({ baseUrl }) => {
    const res = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({
        model: 'glm-5.3',
        messages: [{ role: 'system', content: 'You are a coding agent.' }, { role: 'user', content: 'hi' }],
      }),
    })
    assert.equal(res.status, 200)
    assert.equal((await res.json()).choices[0].message.content, 'ok')
    assert.equal(calls, 2)
  }, { chat: handler })
})
