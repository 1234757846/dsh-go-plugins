// Translate WorkBuddy's OpenAI-style chat stream into DeepSeek Harness
// `StreamChunk`s.
//
// WorkBuddy chunk shape (SSE `data:` JSON):
//   { choices: [{ delta: { role?, content?, reasoning_content?, reasoning?,
//                          tool_calls?: [{ index, id?, function: { name?, arguments? } }],
//                          extra_fields?: object },
//                  finish_reason }], usage? }
// Reasoning signatures arrive in `delta.extra_fields` (nested objects merged
// one level deep across a turn) and go back on the assistant message next
// request as `extra_fields`; they ride on `finish.replayState` here.

import { randomBytes } from 'node:crypto'
import { sseEvents } from './sse.js'
import { namedBack, filterSaid } from './rewrite.js'

const num = (v) => {
  const n = Number(v)
  return Number.isFinite(n) ? n : 0
}

function isRecord(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v)
}

/** Merge WorkBuddy `extra_fields` the way its client does (one level deep). */
export function mergeExtraFields(previous, incoming) {
  const merged = isRecord(previous) ? { ...previous } : {}
  for (const [key, next] of Object.entries(incoming)) {
    const current = merged[key]
    merged[key] = isRecord(current) && isRecord(next) ? { ...current, ...next } : next
  }
  return Object.keys(merged).length > 0 ? merged : undefined
}

/** Map WorkBuddy/OpenAI usage counters to DSH `TokenUsage` (disjoint counts). */
export function mapUsage(u) {
  const prompt = num(u.prompt_tokens ?? u.input_tokens)
  const completion = num(u.completion_tokens ?? u.output_tokens)
  const cached = num(u.prompt_tokens_details?.cached_tokens ?? u.prompt_cache_hit_tokens ?? u.cached_tokens)
  const reasoning = num(u.completion_tokens_details?.reasoning_tokens ?? u.reasoning_tokens)
  const total = num(u.total_tokens) || prompt + completion
  const usage = {
    inputTokens: Math.max(0, prompt - cached),
    outputTokens: completion,
    totalTokens: total,
  }
  if (cached > 0) usage.cacheReadTokens = cached
  if (reasoning > 0) usage.reasoningTokens = reasoning
  return usage
}

function inBandFailure(code, msg) {
  const text = String(msg || '').trim()
  return {
    kind: 'error',
    failure: {
      code: /rate.?limit|too many requests/i.test(text) ? 'RATE_LIMIT' : 'SERVER',
      message: `WorkBuddy 流式响应返回错误${code ? `（code ${code}）` : ''}：${text || 'unknown error'}`,
    },
  }
}

function completionError(ev) {
  if (!isRecord(ev)) return null
  const hasChoices = Array.isArray(ev.choices)
  if (ev.error && !hasChoices) {
    const code = Number.parseInt(ev.error.code, 10) || Number.parseInt(ev.code, 10) || 0
    return { code, msg: ev.error.message || ev.msg || 'error' }
  }
  const code = Number.parseInt(ev.code, 10) || 0
  if (code !== 0 && !hasChoices) return { code, msg: ev.msg || ev.message || `error ${code}` }
  if (typeof ev.msg === 'string' && ev.msg && !hasChoices && !ev.usage) return { code, msg: ev.msg }
  return null
}

/**
 * Stateful chunk translator. Feed it WorkBuddy events; it yields DSH chunks.
 * Use `push(event)` per parsed SSE payload and `end()` once at stream end.
 */
export class StreamTranslator {
  constructor(options = {}) {
    this.names = options.names ?? new Map()
    this.hasTools = options.hasTools === true
    this.nextIndex = 0
    /** @type {Array<object>} open blocks in creation order */
    this.open = []
    this.textBlock = null
    this.reasoningBlock = null
    this.toolBlocks = new Map()
    this.usage = null
    this.extra = undefined
    this.finishReason = null
    this.sawBlock = false
    this.error = null
    this.filterOpen = true
    this.filterHeld = ''
    this.visibleEmitted = false
  }

  #openBlock(type, extra = {}) {
    this.sawBlock = true
    const block = { index: this.nextIndex++, type, open: true, ...extra }
    this.open.push(block)
    return block
  }

  #closeBlock(block) {
    if (!block || !block.open) return null
    block.open = false
    if (block.type === 'text') return { type: 'block-end', index: block.index, block: { type: 'text', text: block.text } }
    if (block.type === 'reasoning') return { type: 'block-end', index: block.index, block: { type: 'reasoning', text: block.text } }
    return { type: 'block-end', index: block.index, block: { type: 'tool-call', id: block.id, name: block.name, arguments: block.arguments } }
  }

  #closeActiveText(out) {
    if (!this.textBlock) return
    const chunk = this.#closeBlock(this.textBlock)
    this.textBlock = null
    if (chunk) out.push(chunk)
  }

  #closeActiveReasoning(out) {
    if (!this.reasoningBlock) return
    const chunk = this.#closeBlock(this.reasoningBlock)
    this.reasoningBlock = null
    if (chunk) out.push(chunk)
  }

  #emitReasoning(text, out) {
    if (!text) return
    if (!this.reasoningBlock) {
      this.#closeActiveText(out)
      this.reasoningBlock = this.#openBlock('reasoning', { text: '' })
      out.push({ type: 'block-start', index: this.reasoningBlock.index, blockType: 'reasoning' })
    }
    this.reasoningBlock.text += text
    out.push({ type: 'reasoning-delta', index: this.reasoningBlock.index, text })
  }

  #emitText(text, out) {
    if (!text) return
    if (!this.textBlock) {
      this.#closeActiveReasoning(out)
      this.textBlock = this.#openBlock('text', { text: '' })
      out.push({ type: 'block-start', index: this.textBlock.index, blockType: 'text' })
    }
    this.textBlock.text += text
    this.visibleEmitted = true
    out.push({ type: 'text-delta', index: this.textBlock.index, text })
  }

  #flushFilter(out) {
    if (!this.filterOpen) return
    this.filterOpen = false
    const held = this.filterHeld
    this.filterHeld = ''
    if (held) this.#emitText(held, out)
  }

  #emitToolCalls(calls, out) {
    if (Array.isArray(calls) && calls.length > 0) this.#flushFilter(out)
    for (const tc of Array.isArray(calls) ? calls : []) {
      if (!isRecord(tc)) continue
      const key = tc.index ?? tc.id ?? this.toolBlocks.size
      let block = this.toolBlocks.get(key)
      if (!block) {
        this.#closeActiveText(out)
        this.#closeActiveReasoning(out)
        const id = typeof tc.id === 'string' && tc.id ? tc.id : `call_${key}_${randomBytes(4).toString('hex')}`
        const name = typeof tc.function?.name === 'string' ? tc.function.name : ''
        block = this.#openBlock('tool-call', { id, name, arguments: '', providerKey: key })
        this.toolBlocks.set(key, block)
        out.push({ type: 'block-start', index: block.index, blockType: 'tool-call' })
      } else if (typeof tc.id === 'string' && tc.id && block.id.startsWith('call_') && block.id.startsWith(`call_${key}_`)) {
        block.id = tc.id
      }
      const name = typeof tc.function?.name === 'string' ? tc.function.name : ''
      const args = typeof tc.function?.arguments === 'string' ? tc.function.arguments : ''
      if (name && name !== block.name) block.name = name
      if (name || args) {
        this.visibleEmitted = true
        out.push({
          type: 'tool-call-delta',
          index: block.index,
          id: block.id,
          ...(name ? { name } : {}),
          argumentsDelta: args,
        })
      }
      block.arguments += args
    }
  }

  /**
   * Consume one WorkBuddy event.
   * @returns {object[]} chunks to yield
   */
  push(ev) {
    const out = []
    if (this.error) return out
    const failure = completionError(ev)
    if (failure) {
      this.error = inBandFailure(failure.code, failure.msg)
      return out
    }
    if (isRecord(ev) && Array.isArray(ev.choices)) {
      for (const choice of ev.choices) {
        const delta = choice?.delta
        if (isRecord(delta)) {
          if (isRecord(delta.extra_fields)) this.extra = mergeExtraFields(this.extra, delta.extra_fields)
          const reasoning = typeof delta.reasoning_content === 'string' && delta.reasoning_content
            ? delta.reasoning_content
            : typeof delta.reasoning === 'string' && delta.reasoning ? delta.reasoning : ''
          if (reasoning) this.#emitReasoning(reasoning, out)
          const text = typeof delta.content === 'string' ? delta.content : ''
          if (text) {
            if (this.filterOpen) {
              this.filterHeld += text
              if (!filterSaid(this.filterHeld)) this.#flushFilter(out)
            } else {
              this.#emitText(text, out)
            }
          }
          const calls = Array.isArray(delta.tool_calls) && delta.tool_calls.length > 0 ? delta.tool_calls : null
          if (calls) this.#emitToolCalls(calls, out)
        }
        if (choice?.finish_reason) this.finishReason = choice.finish_reason
      }
    }
    if (isRecord(ev) && isRecord(ev.usage)) this.usage = ev.usage
    return out
  }

  /** Close blocks, emit usage and the terminal finish chunk. */
  end() {
    const out = []
    const refused = this.finishReason === 'content_filter' && !this.visibleEmitted && this.toolBlocks.size === 0 && !this.error
    if (this.filterOpen) {
      if (refused) {
        // the safety filter's line is not an answer: drop the held text
        this.filterOpen = false
        this.filterHeld = ''
      } else {
        this.#flushFilter(out)
      }
    }
    const openSorted = [...this.open].filter((b) => b.open).sort((a, b) => a.index - b.index)
    for (const block of openSorted) {
      const chunk = this.#closeBlock(block)
      if (chunk) out.push(chunk)
    }
    this.textBlock = null
    this.reasoningBlock = null
    if (this.usage) out.push({ type: 'usage', usage: mapUsage(this.usage) })

    if (this.error) {
      out.push({ type: 'finish', reason: this.error })
      return out
    }
    if (refused) {
      out.push({
        type: 'finish',
        reason: {
          kind: 'error',
          failure: {
            code: 'CONTENT_REFUSED',
            message: 'WorkBuddy 的安全过滤拦截了这条回复（finish_reason=content_filter），没有产生可用内容。',
          },
        },
      })
      return out
    }
    // A stream that ends before any block or finish reason arrived is a
    // transport/protocol failure, not a successful empty answer.
    if (!this.finishReason && !this.sawBlock) {
      out.push({
        type: 'finish',
        reason: {
          kind: 'error',
          failure: {
            code: 'STREAM_CLOSED',
            message: 'WorkBuddy 的流式响应在任何内容或结束标记之前就中断了。',
          },
        },
      })
      return out
    }
    let kind = 'stop'
    if (this.toolBlocks.size > 0 || this.finishReason === 'tool_calls' || this.finishReason === 'function_call') kind = 'tool-calls'
    else if (this.finishReason === 'length') kind = 'max-tokens'
    const finish = { type: 'finish', reason: { kind } }
    if (this.extra) finish.replayState = { response: { extraFields: this.extra } }
    out.push(finish)
    return out
  }
}

/**
 * Translate one WorkBuddy streaming response body.
 * @param {Response} response - a 200 response from /v2/chat/completions
 * @param {{names?: Map<string,string>, hasTools?: boolean, signal?: AbortSignal}} [options]
 * @returns {AsyncGenerator<object>} DSH StreamChunk values
 */
export async function* translateWorkBuddyStream(response, options = {}) {
  const { names = new Map(), hasTools = false, signal } = options
  const translator = new StreamTranslator({ names, hasTools })
  const contentType = String(response.headers?.get?.('content-type') ?? '')
  if (!/text\/event-stream/i.test(contentType)) {
    // Not an SSE stream: either a JSON error envelope or a complete JSON answer.
    const text = await response.text()
    let json
    try {
      json = JSON.parse(text)
    } catch {
      json = null
    }
    if (isRecord(json) && Array.isArray(json.choices)) {
      const choice = json.choices[0]
      const message = choice?.message ?? {}
      if (isRecord(message.extra_fields)) translator.extra = mergeExtraFields(translator.extra, message.extra_fields)
      const reasoning = typeof message.reasoning_content === 'string' && message.reasoning_content
        ? message.reasoning_content
        : typeof message.reasoning === 'string' ? message.reasoning : ''
      const chunks = []
      // reuse push() with synthesized deltas so filtering and ordering stay identical
      if (typeof reasoning === 'string' && reasoning) chunks.push(...translator.push({ choices: [{ delta: { reasoning_content: reasoning } }] }))
      if (typeof message.content === 'string' && message.content) chunks.push(...translator.push({ choices: [{ delta: { content: message.content } }] }))
      if (Array.isArray(message.tool_calls) && message.tool_calls.length) {
        chunks.push(...translator.push({ choices: [{ delta: { tool_calls: message.tool_calls } }] }))
      }
      chunks.push(...translator.push({ choices: [{ delta: {}, finish_reason: choice?.finish_reason }], ...(json.usage ? { usage: json.usage } : {}) }))
      for (const chunk of chunks) yield chunk
      for (const chunk of translator.end()) yield chunk
      return
    }
    const error = completionError(json)
    if (error) {
      const failure = inBandFailure(error.code, error.msg)
      yield { type: 'finish', reason: failure }
      return
    }
    yield {
      type: 'finish',
      reason: { kind: 'error', failure: { code: 'MALFORMED_RESPONSE', message: `WorkBuddy 返回了无法解析的响应：${text.slice(0, 200)}` } },
    }
    return
  }

  for await (const ev of sseEvents(response.body, { signal })) {
    if (namedBack(ev, names)) {
      // names were translated back in place
    }
    const chunks = translator.push(ev)
    for (const chunk of chunks) yield chunk
  }
  for (const chunk of translator.end()) yield chunk
}
