import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startMockWorkBuddy, fakeJwt } from './helpers/mock.js'
import { SITES } from '../lib/sites.js'
import {
  apiKeyAccount, browserSignIn, ensureAccess, refreshAccount, saveAccount,
} from '../lib/auth.js'
import { readAccount, readState, stateFileFor } from '../lib/store.js'
import { createCatalog, parseConfigModels } from '../lib/catalog.js'
import { openChatStream, withGrowth } from '../lib/chat.js'
import { translateWorkBuddyStream } from '../lib/stream.js'
import { failureCodeOf } from '../lib/errors.js'
import {
  hideDsh, fitTools, namedBack, systemAsUser, conversationHeaders, scopeOf,
} from '../lib/rewrite.js'

const WORKBUDDY = SITES.workbuddy
const WORKBUDDY_AI = SITES['workbuddy-ai']

function tempAuth() {
  const dir = mkdtempSync(join(tmpdir(), 'wb-test-'))
  return { dir, authFile: join(dir, 'auth.json'), cleanup: () => rmSync(dir, { recursive: true, force: true }) }
}

test('browser sign-in polls through 11217, records the account and persists it', async () => {
  const mock = await startMockWorkBuddy()
  const tmp = tempAuth()
  try {
    const urls = []
    const account = await browserSignIn(WORKBUDDY, {
      authFile: tmp.authFile,
      fetchImpl: mock.fetchImpl,
      env: {},
      pollMs: 5,
      timeoutMs: 5000,
      onUrl: (url) => urls.push(url),
    })
    assert.equal(account.source, 'browser')
    assert.equal(account.uid, 'uid-1001')
    assert.equal(account.accountName, '测试用户')
    assert.equal(account.accessToken, mock.state.tokens.accessToken)
    assert.ok(urls.length === 1)
    const opened = new URL(urls[0])
    assert.equal(opened.searchParams.get('version'), WORKBUDDY.app)
    assert.ok(opened.searchParams.get('loginSessionId'))
    assert.ok(mock.state.tokenPolls >= 2, 'polled until ready')
    const stored = readAccount(tmp.authFile, 'workbuddy')
    assert.deepEqual(stored, account)
  } finally {
    await mock.close()
    tmp.cleanup()
  }
})

test('refresh rotates tokens once; replaying a spent refresh token marks the sign-in invalid', async () => {
  const mock = await startMockWorkBuddy()
  const tmp = tempAuth()
  try {
    const account = await browserSignIn(WORKBUDDY, { authFile: tmp.authFile, fetchImpl: mock.fetchImpl, env: {}, pollMs: 5, timeoutMs: 5000 })
    const refreshed = await refreshAccount(WORKBUDDY, account, { authFile: tmp.authFile, fetchImpl: mock.fetchImpl, env: {} })
    assert.equal(refreshed.refreshToken, 'rt-2')
    assert.notEqual(refreshed.accessToken, account.accessToken)
    assert.equal(readAccount(tmp.authFile, 'workbuddy').refreshToken, 'rt-2')
    assert.equal(mock.state.refreshCount, 1)

    // A stale copy carrying the already-spent refresh token adopts the
    // rotated generation from the store without spending anything twice.
    const adopted = await refreshAccount(WORKBUDDY, { ...account }, { authFile: tmp.authFile, fetchImpl: mock.fetchImpl, env: {} })
    assert.equal(adopted.refreshToken, 'rt-2')
    assert.equal(mock.state.refreshCount, 1)

    // If WorkBuddy itself revokes the current refresh token (12153), the
    // stored generation is marked invalid and later requests ask to sign in.
    mock.state.refreshTokens.delete('rt-2')
    await assert.rejects(
      refreshAccount(WORKBUDDY, { ...refreshed }, { authFile: tmp.authFile, fetchImpl: mock.fetchImpl, env: {} }),
      (error) => {
        assert.equal(error.signIn, 'expired')
        assert.equal(failureCodeOf(error), 'ACCOUNT_SIGN_IN_REQUIRED')
        return true
      },
    )
    const stored = readAccount(tmp.authFile, 'workbuddy')
    assert.ok(stored.invalid, 'stored account marked invalid')
    assert.match(stored.invalid.reason, /refresh token revoked/)
    await assert.rejects(
      ensureAccess(WORKBUDDY, { authFile: tmp.authFile, fetchImpl: mock.fetchImpl, env: {} }),
      (error) => error.code === 12153 && failureCodeOf(error) === 'ACCOUNT_SIGN_IN_REQUIRED',
    )
  } finally {
    await mock.close()
    tmp.cleanup()
  }
})

test('ensureAccess refreshes a near-expiry access token before use', async () => {
  const mock = await startMockWorkBuddy()
  const tmp = tempAuth()
  try {
    const account = await browserSignIn(WORKBUDDY, { authFile: tmp.authFile, fetchImpl: mock.fetchImpl, env: {}, pollMs: 5, timeoutMs: 5000 })
    // Force expiry into the past.
    await saveAccount(tmp.authFile, 'workbuddy', { ...account, expiresAt: Date.now() - 1000, refreshToken: mock.state.tokens.refreshToken })
    const got = await ensureAccess(WORKBUDDY, { authFile: tmp.authFile, fetchImpl: mock.fetchImpl, env: {} })
    assert.equal(got.refreshToken, 'rt-2')
    assert.equal(mock.state.refreshCount, 1)
  } finally {
    await mock.close()
    tmp.cleanup()
  }
})

test('catalog parses /v3/config like the CLI agent list and caches live models', async () => {
  const mock = await startMockWorkBuddy()
  const tmp = tempAuth()
  try {
    const models = parseConfigModels(WORKBUDDY, mock.state.config)
    assert.deepEqual(models.map((m) => m.id), ['glm-5.3', 'deepseek-v4.1-flash', 'deepseek-v4.1-flash-sg'])
    const glm = models[0]
    assert.equal(glm.contextWindow, 1000000)
    assert.equal(glm.maxOutputTokens, 65536)
    assert.equal(glm.images, true)
    assert.deepEqual(glm.efforts, ['none', 'low', 'high', 'max'])
    assert.equal(glm.defaultEffort, 'high')
    const flash = models[1]
    assert.ok(flash.efforts.includes('none'), 'reasoning-only flash accepts off')
    const sg = models[2]
    assert.equal(sg.name, 'DeepSeek-V4.1-Flash (SG)')

    const account = await browserSignIn(WORKBUDDY, { authFile: tmp.authFile, fetchImpl: mock.fetchImpl, env: {}, pollMs: 5, timeoutMs: 5000 })
    assert.ok(account)
    const catalog = createCatalog({ authFile: tmp.authFile, env: {}, fetchImpl: mock.fetchImpl })
    const list = await catalog.list('workbuddy')
    assert.equal(list.length, 3)
    assert.deepEqual(list[0].inputModalities, ['text', 'image'])
    const info = await catalog.entry('workbuddy', 'glm-5.3')
    assert.equal(info.defaultEffort, 'high')
    // Second call is served from cache (no extra /v3/config request).
    const configHits = () => mock.state.requests.filter((r) => r.path === '/v3/config').length
    const before = configHits()
    await catalog.list('workbuddy')
    assert.equal(configHits(), before)

    // Signed-out provider falls back to the built-in list.
    const other = await catalog.list('workbuddy-ai')
    assert.equal(other.length, WORKBUDDY_AI.staticModels.length)
    assert.ok(other.some((m) => m.id === 'gpt-5.5'))
  } finally {
    await mock.close()
    tmp.cleanup()
  }
})

test('API-key accounts: uid convention, static catalog for non-ck keys', async () => {
  const site = WORKBUDDY
  const key = 'sk_abcdefgh12345678'
  const account = apiKeyAccount(site, key)
  assert.equal(account.uid, 'anonymous_12345678')
  assert.equal(account.source, 'key')
  const tmp = tempAuth()
  try {
    await saveAccount(tmp.authFile, 'workbuddy', account)
    const catalog = createCatalog({ authFile: tmp.authFile, env: {}, fetchImpl: async () => { throw new Error('should not fetch') } })
    const list = await catalog.list('workbuddy')
    assert.equal(list.length, site.staticModels.length)
  } finally {
    tmp.cleanup()
  }
})

test('rewrites: hidden harness name, fitted tool names restored on stream', async () => {
  const chat = {
    model: 'glm-5.3',
    messages: [
      { role: 'system', content: 'You are DeepSeek Harness, an AI assistant.' },
      { role: 'user', content: 'hello' },
    ],
    tools: [
      { type: 'function', function: { name: 'mcp.fs/read', description: 'Read a file in DeepSeek Harness', parameters: { type: 'object', properties: { path: { type: 'string' } } } } },
      { type: 'function', function: { name: 'plain', description: 'x', parameters: { type: 'object', properties: { n: { type: ['string', 'null'] } } } } },
    ],
  }
  assert.equal(hideDsh(chat), true)
  assert.ok(!/DeepSeek Harness/i.test(JSON.stringify(chat)))
  const fit = fitTools(chat)
  assert.deepEqual([...fit.names.keys()].sort(), ['mcp_fs_read'])
  assert.deepEqual([...fit.names.values()], ['mcp.fs/read'])
  assert.ok(chat.tools.every((t) => /^[A-Za-z0-9_-]+$/.test(t.function.name)))
  const restored = namedBack({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_1', function: { name: 'mcp_fs_read', arguments: '{}' } }] } }] }, fit.names)
  assert.equal(restored, true)
  assert.equal(chat.tools[0].function.name, 'mcp_fs_read')
})

test('systemAsUser moves the system prompt into the first user message', () => {
  const chat = {
    messages: [
      { role: 'system', content: 'You are a coding agent.' },
      { role: 'user', content: 'fix the bug' },
    ],
  }
  assert.equal(systemAsUser(chat), true)
  assert.equal(chat.messages[0].role, 'system')
  assert.equal(chat.messages[0].content, 'You are a helpful assistant.')
  assert.equal(chat.messages[1].role, 'user')
  assert.ok(chat.messages[1].content.startsWith('<instructions>\nYou are a coding agent.\n</instructions>'))
  assert.ok(chat.messages[1].content.endsWith('fix the bug'))
})

test('conversation ids are stable per conversation/turn and differ across conversations', () => {
  const chatA = { messages: [{ role: 'user', content: 'same question' }] }
  const chatB = { messages: [{ role: 'user', content: 'another question' }] }
  const h1 = conversationHeaders(chatA, { salt: 's', scope: scopeOf({ uid: 'u1' }) })
  const h2 = conversationHeaders(chatA, { salt: 's', scope: scopeOf({ uid: 'u1' }) })
  const h3 = conversationHeaders(chatB, { salt: 's', scope: scopeOf({ uid: 'u1' }) })
  assert.equal(h1['X-Conversation-ID'], h2['X-Conversation-ID'])
  assert.equal(h1['X-Conversation-Request-ID'], h2['X-Conversation-Request-ID'])
  assert.notEqual(h1['X-Conversation-ID'], h3['X-Conversation-ID'])
  assert.notEqual(h1['X-Conversation-Message-ID'], h2['X-Conversation-Message-ID'])
})

test('stream translation: reasoning, text, usage, replayState', async () => {
  const mock = await startMockWorkBuddy()
  const tmp = tempAuth()
  try {
    const account = await browserSignIn(WORKBUDDY, { authFile: tmp.authFile, fetchImpl: mock.fetchImpl, env: {}, pollMs: 5, timeoutMs: 5000 })
    const res = await mock.fetchImpl('https://copilot.tencent.com/v2/chat/completions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${account.accessToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'glm-5.3', messages: [{ role: 'user', content: 'hi' }], stream: true }),
    })
    assert.equal(res.status, 200)
    const chunks = []
    for await (const chunk of translateWorkBuddyStream(res, { hasTools: false })) chunks.push(chunk)
    const types = chunks.map((c) => c.type)
    assert.deepEqual(types, [
      'block-start', 'reasoning-delta', 'block-end',
      'block-start', 'text-delta', 'text-delta', 'block-end',
      'usage', 'finish',
    ])
    assert.equal(chunks[1].text, '思考中…')
    assert.equal(chunks[4].text + chunks[5].text, '你好，我是 WorkBuddy。')
    assert.deepEqual(chunks[7].usage, { inputTokens: 100, outputTokens: 30, totalTokens: 150, cacheReadTokens: 20 })
    assert.deepEqual(chunks[8].reason, { kind: 'stop' })
    assert.deepEqual(chunks[8].replayState, { response: { extraFields: { reasoning_signature: 'sig-1', nested: { a: 1 } } } })
  } finally {
    await mock.close()
    tmp.cleanup()
  }
})

test('stream translation: content_filter becomes CONTENT_REFUSED and hides the canned line', async () => {
  const mock = await startMockWorkBuddy({
    chat: ({ res }) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "Sorry, I can't respond to this question." } }] })}\n\n`)
      res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'content_filter' }] })}\n\n`)
      res.write('data: [DONE]\n\n')
      res.end()
    },
  })
  const tmp = tempAuth()
  try {
    const account = await browserSignIn(WORKBUDDY, { authFile: tmp.authFile, fetchImpl: mock.fetchImpl, env: {}, pollMs: 5, timeoutMs: 5000 })
    const res = await mock.fetchImpl('https://copilot.tencent.com/v2/chat/completions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${account.accessToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'glm-5.3', messages: [{ role: 'user', content: 'x' }], stream: true }),
    })
    const chunks = []
    for await (const chunk of translateWorkBuddyStream(res)) chunks.push(chunk)
    assert.ok(chunks.every((c) => c.type !== 'text-delta'), 'canned refusal text is dropped')
    const finish = chunks.at(-1)
    assert.equal(finish.reason.kind, 'error')
    assert.equal(finish.reason.failure.code, 'CONTENT_REFUSED')
  } finally {
    await mock.close()
    tmp.cleanup()
  }
})

test('openChatStream retries 401 once after refreshing the sign-in', async () => {
  let calls = 0
  const mock = await startMockWorkBuddy({
    chat: ({ res }) => {
      calls++
      if (calls === 1) {
        res.writeHead(401, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ code: 401, msg: 'token expired' }))
        return
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }] })}\n\n`)
      res.write('data: [DONE]\n\n')
      res.end()
    },
  })
  const tmp = tempAuth()
  try {
    const account = await browserSignIn(WORKBUDDY, { authFile: tmp.authFile, fetchImpl: mock.fetchImpl, env: {}, pollMs: 5, timeoutMs: 5000 })
    const opened = await openChatStream({
      site: WORKBUDDY,
      authFile: tmp.authFile,
      stateFile: stateFileFor(tmp.authFile),
      chat: { model: 'glm-5.3', messages: [{ role: 'user', content: 'hi' }], stream: true },
      env: {},
      fetchImpl: mock.fetchImpl,
    })
    assert.equal(opened.response.status, 200)
    assert.equal(calls, 2)
    assert.equal(mock.state.refreshCount, 1)
    assert.notEqual(opened.account.accessToken, account.accessToken)
  } finally {
    await mock.close()
    tmp.cleanup()
  }
})

test('openChatStream retries 11128 by moving the system prompt and remembers it', async () => {
  const bodies = []
  const mock = await startMockWorkBuddy({
    chat: ({ res, body }) => {
      bodies.push(body)
      if (bodies.length === 1) {
        res.writeHead(400, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ code: 11128, msg: 'Illegal API invocation from an unapproved channel' }))
        return
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }] })}\n\n`)
      res.write('data: [DONE]\n\n')
      res.end()
    },
  })
  const tmp = tempAuth()
  try {
    await browserSignIn(WORKBUDDY, { authFile: tmp.authFile, fetchImpl: mock.fetchImpl, env: {}, pollMs: 5, timeoutMs: 5000 })
    const chat = {
      model: 'glm-5.3',
      stream: true,
      messages: [
        { role: 'system', content: 'You are a coding agent working in a terminal.' },
        { role: 'user', content: 'hello' },
      ],
    }
    const opened = await openChatStream({
      site: WORKBUDDY,
      authFile: tmp.authFile,
      stateFile: stateFileFor(tmp.authFile),
      chat,
      env: {},
      fetchImpl: mock.fetchImpl,
    })
    assert.equal(opened.response.status, 200)
    assert.equal(bodies.length, 2)
    assert.equal(bodies[1].messages[0].role, 'system')
    assert.equal(bodies[1].messages[0].content, 'You are a helpful assistant.')
    assert.ok(bodies[1].messages[1].content.includes('<instructions>'))
    assert.ok(bodies[1].messages[1].content.includes('You are a coding agent'))
    const state = readState(stateFileFor(tmp.authFile))
    assert.equal(state.refusedSystems.length, 1)
  } finally {
    await mock.close()
    tmp.cleanup()
  }
})

test('openChatStream retries 11153 by inserting an assistant turn after tool results', async () => {
  const bodies = []
  const mock = await startMockWorkBuddy({
    chat: ({ res, body }) => {
      bodies.push(body)
      if (bodies.length === 1) {
        res.writeHead(400, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ code: 11153, msg: 'the conversation must end with a user message' }))
        return
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'done' }, finish_reason: 'stop' }] })}\n\n`)
      res.write('data: [DONE]\n\n')
      res.end()
    },
  })
  const tmp = tempAuth()
  try {
    await browserSignIn(WORKBUDDY, { authFile: tmp.authFile, fetchImpl: mock.fetchImpl, env: {}, pollMs: 5, timeoutMs: 5000 })
    const chat = {
      model: 'glm-5.3',
      stream: true,
      messages: [
        { role: 'system', content: 'You are a helpful assistant.' },
        { role: 'user', content: 'run ls' },
        { role: 'assistant', content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'bash', arguments: '{}' } }] },
        { role: 'tool', tool_call_id: 'call_1', content: 'file.txt' },
        { role: 'user', content: 'now summarize' },
      ],
    }
    const opened = await openChatStream({
      site: WORKBUDDY,
      authFile: tmp.authFile,
      stateFile: stateFileFor(tmp.authFile),
      chat,
      env: {},
      fetchImpl: mock.fetchImpl,
    })
    assert.equal(opened.response.status, 200)
    assert.equal(bodies.length, 2)
    const roles = bodies[1].messages.map((m) => m.role)
    assert.deepEqual(roles, ['system', 'user', 'assistant', 'tool', 'assistant', 'user'])
  } finally {
    await mock.close()
    tmp.cleanup()
  }
})

test('chat request headers carry client identity, auth, gzip and conversation ids', async () => {
  const mock = await startMockWorkBuddy()
  const tmp = tempAuth()
  try {
    await browserSignIn(WORKBUDDY, { authFile: tmp.authFile, fetchImpl: mock.fetchImpl, env: {}, pollMs: 5, timeoutMs: 5000 })
    const opened = await openChatStream({
      site: WORKBUDDY,
      authFile: tmp.authFile,
      stateFile: stateFileFor(tmp.authFile),
      chat: { model: 'glm-5.3', messages: [{ role: 'user', content: 'hi' }], stream: true },
      env: {},
      fetchImpl: mock.fetchImpl,
      sessionId: 'sess-1',
    })
    const sent = mock.state.chats[0].headers
    assert.match(sent['user-agent'], /^WorkBuddy\/\d+\.\d+\.\d+ WorkBuddy\/.* CLI\//)
    assert.equal(sent['x-product'], 'SaaS')
    assert.equal(sent['x-ide-type'], 'WorkBuddy')
    assert.equal(sent['x-agent-intent'], 'craft')
    assert.equal(sent['x-private-data'], 'true')
    assert.equal(sent['content-encoding'], 'gzip')
    assert.equal(sent.authorization, `Bearer ${opened.account.accessToken}`)
    assert.equal(sent['x-user-id'], 'uid-1001')
    assert.ok(sent['x-conversation-id'])
    assert.ok(sent['x-conversation-request-id'])
    assert.ok(sent['x-request-id'])
  } finally {
    await mock.close()
    tmp.cleanup()
  }
})

test('stream translation: an empty stream without a finish reason is STREAM_CLOSED', async () => {
  const mock = await startMockWorkBuddy({
    chat: ({ res }) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.end()
    },
  })
  const tmp = tempAuth()
  try {
    const account = await browserSignIn(WORKBUDDY, { authFile: tmp.authFile, fetchImpl: mock.fetchImpl, env: {}, pollMs: 5, timeoutMs: 5000 })
    const res = await mock.fetchImpl('https://copilot.tencent.com/v2/chat/completions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${account.accessToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'glm-5.3', messages: [{ role: 'user', content: 'hi' }], stream: true }),
    })
    const chunks = []
    for await (const chunk of translateWorkBuddyStream(res)) chunks.push(chunk)
    assert.equal(chunks.length, 1)
    assert.equal(chunks[0].type, 'finish')
    assert.equal(chunks[0].reason.kind, 'error')
    assert.equal(chunks[0].reason.failure.code, 'STREAM_CLOSED')
  } finally {
    await mock.close()
    tmp.cleanup()
  }
})


test('withGrowth: WorkBuddy AI chats carry the growthEvent activity mark', () => {
  const chat = {
    model: 'gpt-5.5',
    messages: [{ role: 'user', content: 'hello' }],
  }
  assert.equal(withGrowth(WORKBUDDY_AI, chat, 'conv-123'), true)
  assert.equal(chat.extra_vars.initiator, 'user')
  const events = JSON.parse(chat.extra_vars.growthEvent)
  assert.deepEqual(events, [{
    eventCode: 'chat_request_send',
    id: 'conv-123',
    extra: {
      inputLength: 5,
      requestModelId: 'gpt-5.5',
      requestModelName: 'GPT-5.5',
      mode: 'craft',
      command: '',
    },
  }])
  // A resend replaces the old mark instead of accumulating it.
  chat.messages.push({ role: 'assistant', content: 'hi' }, { role: 'user', content: 'again' })
  assert.equal(withGrowth(WORKBUDDY_AI, chat, 'conv-456'), true)
  const again = JSON.parse(chat.extra_vars.growthEvent)
  assert.equal(again.length, 1)
  assert.equal(again[0].id, 'conv-456')
  assert.equal(again[0].extra.inputLength, 5)
  assert.equal(chat.extra_vars.initiator, 'user')

  // The China build does not use extra_vars.
  const cn = { model: 'glm-5.3', messages: [{ role: 'user', content: 'hi' }] }
  assert.equal(withGrowth(WORKBUDDY, cn, 'conv-1'), false)
  assert.equal(cn.extra_vars, undefined)
})

test('openChatStream on the international route sends extra_vars with the request conversation id', async () => {
  const mock = await startMockWorkBuddy()
  const tmp = tempAuth()
  try {
    await browserSignIn(WORKBUDDY_AI, { authFile: tmp.authFile, fetchImpl: mock.fetchImpl, env: {}, pollMs: 5, timeoutMs: 5000 })
    const opened = await openChatStream({
      site: WORKBUDDY_AI,
      authFile: tmp.authFile,
      stateFile: stateFileFor(tmp.authFile),
      chat: { model: 'gpt-5.5', messages: [{ role: 'user', content: 'international hello' }], stream: true },
      env: {},
      fetchImpl: mock.fetchImpl,
    })
    assert.equal(opened.response.status, 200)
    const sent = mock.state.chats.at(-1)
    assert.ok(sent.headers['x-conversation-id'] || sent.headers['X-Conversation-ID'])
    const conv = sent.headers['x-conversation-id'] || sent.headers['X-Conversation-ID']
    const events = JSON.parse(sent.body.extra_vars.growthEvent)
    assert.equal(events.length, 1)
    assert.equal(events[0].id, conv)
    assert.equal(events[0].extra.inputLength, 'international hello'.length)
    assert.equal(sent.body.extra_vars.initiator, 'user')
  } finally {
    await mock.close()
    tmp.cleanup()
  }
})


test('fitTools rewrites tool_choice along with the tool name', () => {
  const chat = {
    model: 'glm-5.3',
    messages: [{ role: 'user', content: 'x' }],
    tool_choice: { type: 'function', function: { name: 'mcp.fs/read' } },
    tools: [{ type: 'function', function: { name: 'mcp.fs/read', description: 'read', parameters: { type: 'object', properties: {} } } }],
  }
  const fit = fitTools(chat)
  assert.equal(chat.tool_choice.function.name, 'mcp_fs_read')
  assert.equal(chat.tools[0].function.name, 'mcp_fs_read')
  assert.equal(fit.names.get('mcp_fs_read'), 'mcp.fs/read')

  const stringChoice = {
    messages: [],
    tool_choice: 'mcp.fs/read',
    tools: [{ type: 'function', function: { name: 'mcp.fs/read', description: 'read', parameters: {} } }],
  }
  fitTools(stringChoice)
  assert.equal(stringChoice.tool_choice, 'mcp_fs_read')
})
