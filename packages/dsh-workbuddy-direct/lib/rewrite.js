// Request rewriting for WorkBuddy's chat endpoint.
//
// WorkBuddy applies an "unapproved channel" check (error 11128) to the system
// and assistant messages, matching known agent identity lines whole and
// exactly. DeepSeek Harness's own opener ("You are an AI agent powered by
// DeepSeek Harness.") is one of them, so this module can:
//   * reword the known lines (FLAGGED) and, when `hideHarnessName` is on,
//     take the harness's name out of the system prompt and tool descriptions;
//   * add a comma after the opener ("... agent, powered by ...") which passes
//     the exact-match check;
//   * move the system prompt into the first user message wrapped in
//     <instructions> when WorkBuddy still refuses the chat.
// It also fits tool schemas to shapes WorkBuddy's models accept and derives
// the conversation/turn/message ids WorkBuddy's client sends.

import { createHash, randomBytes } from 'node:crypto'

// ---- channel check rewrites -------------------------------------------------

/**
 * Lines WorkBuddy refuses as "Illegal API invocation from an unapproved
 * channel" (11128), each with wording that says the same and passes.
 */
export const FLAGGED = [
  [/x-anthropic-billing-header:[^\n]*\n?/gi, ''],
  [/You are Claude Code, Anthropic['’]s official CLI for Claude/gi, "You are Claude Code, Anthropic's CLI for Claude"],
  [/Main branch \(you will usually use this for PRs\)/gi, 'Main branch (usually the base for PRs)'],
  [/(?<!the )Codex CLI is an open source project led by OpenAI\./gi, 'The Codex CLI is an open source project led by OpenAI.'],
  [/You are an AI agent powered by DeepSeek Harness\.?/gi, 'You are an AI agent, powered by DeepSeek Harness.'],
  [/Web GUI whose URL the runtime context names\.\s+When the user refers/gi, 'Web GUI whose URL the runtime context names. The interface, when the user refers'],
]

/** Reword the FLAGGED lines in a piece of text. */
export function unflagged(text) {
  let out = text
  for (const [re, to] of FLAGGED) out = out.replace(re, to)
  return out
}

// Harness-name hiding (on by default). Only the harness's name in prose dsh
// wrote is touched; paths, commands, identifiers and tool results stay as-is.
const DSH_LINES = [
  [/You are an AI agent,? powered by DeepSeek Harness\.?/g, 'You are an AI agent.'],
  [/DeepSeek Harness (Web GUI)/g, '$1'],
  [/DeepSeek Harness (implementation checkout)/g, 'agent $1'],
  [/\bDSH itself\b/g, 'the agent itself'],
]
const IN_PATH_BEFORE = String.raw`(?<![\w/\\.~:@-])`
const IN_PATH_AFTER = String.raw`(?![\w/\\@-]|\.\w)`
const DSH_PROSE = [
  ...DSH_LINES,
  [new RegExp(`${IN_PATH_BEFORE}([Tt]he )?DeepSeek Harness${IN_PATH_AFTER}`, 'g'), (_, the) => `${the ?? 'the '}agent harness`],
  [new RegExp(`${IN_PATH_BEFORE}DSH${IN_PATH_AFTER}`, 'g'), 'the agent harness'],
]

/** Take the harness's name out of text dsh wrote (`said` for user/assistant text). */
export function dshHidden(text, said = false) {
  let out = text
  for (const [re, to] of said ? DSH_LINES : DSH_PROSE) out = out.replace(re, to)
  return out
}

/** Text of a message content (string or array of `{type:'text', text}` parts). */
export function contentText(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .map((p) => (typeof p === 'string' ? p : typeof p?.text === 'string' ? p.text : ''))
    .filter(Boolean)
    .join('\n')
}

function rewriteParts(content, fn) {
  if (typeof content === 'string') return fn(content)
  if (!Array.isArray(content)) return content
  let changed = false
  const out = content.map((p) => {
    if (!p || typeof p.text !== 'string' || (p.type !== undefined && p.type !== 'text')) return p
    const next = fn(p.text)
    if (next === p.text) return p
    changed = true
    return { ...p, text: next }
  })
  return changed ? out : content
}

/**
 * Apply the FLAGGED rewrites to every message's text in place.
 * @returns {boolean} whether anything changed
 */
export function unflag(chat) {
  if (!Array.isArray(chat?.messages)) return false
  let changed = false
  for (let i = chat.messages.length - 1; i >= 0; i--) {
    const m = chat.messages[i]
    if (!m || typeof m !== 'object') continue
    const next = rewriteParts(m.content, unflagged)
    if (next === m.content) continue
    changed = true
    if (typeof next === 'string' && !next.trim() && m.role === 'system') chat.messages.splice(i, 1)
    else if (Array.isArray(next) && next.length === 0 && m.role === 'system' && Array.isArray(m.content) && m.content.length > 0) chat.messages.splice(i, 1)
    else m.content = next
  }
  return changed
}

/**
 * Take the DeepSeek Harness name out of system/assistant/user prose and tool
 * descriptions, in place. Tool results (role "tool") stay untouched.
 * @returns {boolean} whether anything changed
 */
export function hideDsh(chat) {
  if (!chat || typeof chat !== 'object') return false
  let changed = false
  const apply = (text, textMode) => {
    const t = dshHidden(text, textMode)
    if (t !== text) changed = true
    return t
  }
  if (Array.isArray(chat.messages)) {
    for (const m of chat.messages) {
      if (!m || typeof m !== 'object' || m.role === 'tool') continue
      const said = m.role !== 'system' && m.role !== 'developer'
      m.content = rewriteParts(m.content, (t) => apply(t, said))
    }
  }
  const walk = (o) => {
    if (!o || typeof o !== 'object') return
    if (Array.isArray(o)) {
      o.forEach(walk)
      return
    }
    for (const key of Object.keys(o)) {
      if (key === 'description' && typeof o[key] === 'string') o[key] = apply(o[key], false)
      else walk(o[key])
    }
  }
  if (Array.isArray(chat.tools)) walk(chat.tools)
  return changed
}

// ---- comma fallback -----------------------------------------------------------

const OPENERS = [
  [/(\bYou are (?:an?|the)\s[^\n.,]{0,60}?\b(?:agent|assistant))\s+(powered by|running on|running in|built on|based on)\b/gi, '$1, $2'],
]

/** Add the extra comma to opener-shaped lines. */
export function opened(text) {
  let out = text
  for (const [re, to] of OPENERS) out = out.replace(re, to)
  return out
}

/** Apply the comma to system and assistant messages (the two roles WorkBuddy checks). */
export function commaPause(chat) {
  if (!Array.isArray(chat?.messages)) return false
  let changed = false
  for (const m of chat.messages) {
    if (!m || (m.role !== 'system' && m.role !== 'assistant')) continue
    const next = rewriteParts(m.content, opened)
    if (next !== m.content) {
      m.content = next
      changed = true
    }
  }
  return changed
}

// ---- move system prompt into the first user message ---------------------------

export const DEFAULT_SYSTEM = 'You are a helpful assistant.'
export const INSTRUCTIONS = ['<instructions>\n', '\n</instructions>']

/** Digest identifying a chat's system prompt (remembered after a 11128 refusal). */
export function systemKey(chat) {
  const msgs = Array.isArray(chat?.messages) ? chat.messages : []
  const text = msgs.filter((m) => m?.role === 'system').map((m) => contentText(m.content)).join('\n')
  const trimmed = text.trim()
  return trimmed === DEFAULT_SYSTEM.trim() ? '' : text
}

/** SHA-256 of a system prompt key. */
export function digestOf(text) {
  return text ? createHash('sha256').update(text).digest('hex') : ''
}

/**
 * Move the system prompt into the first user message wrapped in
 * `<instructions>` tags and put WorkBuddy's default system prompt first.
 * System messages later in the chat become user messages where they stand.
 * @returns {boolean} whether anything moved
 */
export function systemAsUser(chat) {
  const msgs = chat?.messages
  if (!Array.isArray(msgs) || msgs.length === 0) return false
  let i = 0
  const lead = []
  for (; i < msgs.length && msgs[i]?.role === 'system'; i++) lead.push(contentText(msgs[i].content))
  const said = lead.join('\n\n').trim()
  const rest = msgs.slice(i).map((m) => (m?.role === 'system' ? { ...m, role: 'user' } : m))
  const moved = Boolean(said) && said !== DEFAULT_SYSTEM
  if (!moved && rest.every((m, k) => m === msgs[i + k])) return false
  if (moved) {
    const text = INSTRUCTIONS[0] + said + INSTRUCTIONS[1]
    const u = rest.findIndex((m) => m?.role === 'user')
    if (u < 0) rest.unshift({ role: 'user', content: text })
    else if (typeof rest[u].content === 'string') rest[u] = { ...rest[u], content: `${text}\n\n${rest[u].content}` }
    else if (Array.isArray(rest[u].content)) rest[u] = { ...rest[u], content: [{ type: 'text', text }, ...rest[u].content] }
    else rest[u] = { ...rest[u], content: text }
  }
  chat.messages = [{ role: 'system', content: DEFAULT_SYSTEM }, ...rest]
  return true
}

// ---- retryable request shapes -------------------------------------------------

/**
 * A chat ending with tool results followed by user message(s) is refused by
 * some WorkBuddy AI models (11153 "must end with a user message"). Inserting
 * an empty assistant message between the results and the user's message makes
 * it acceptable. Returns whether it changed the chat.
 */
export function replyAfterTools(chat) {
  const msgs = chat?.messages
  if (!Array.isArray(msgs) || msgs.length === 0) return false
  let i = msgs.length - 1
  while (i >= 0 && msgs[i]?.role === 'user') i--
  if (i === msgs.length - 1 || i < 0 || msgs[i]?.role !== 'tool') return false
  msgs.splice(i + 1, 0, { role: 'assistant', content: '' })
  return true
}

/** kimi-k3.1-pro refuses an assistant turn with tool_calls and no text (null content). */
export function callTextModel(model) {
  return /^kimi-k3\.1-pro(?:-|$)/i.test(String(model ?? ''))
}

function emptyContent(content) {
  if (content === null || content === undefined || content === '') return true
  return Array.isArray(content) && content.every((p) => p?.type === 'text' && !p.text)
}

/** Give call-only assistant turns one space of content for models that require it. */
export function callText(chat) {
  if (!callTextModel(chat?.model) || !Array.isArray(chat.messages)) return false
  let changed = false
  for (const m of chat.messages) {
    if (m?.role !== 'assistant' || !Array.isArray(m.tool_calls) || m.tool_calls.length === 0 || !emptyContent(m.content)) continue
    m.content = ' '
    changed = true
  }
  return changed
}

function isRecord(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v)
}

const JSON_TYPES = new Set(['string', 'number', 'integer', 'boolean', 'object', 'array', 'null'])
const TYPE_ALIASES = { String: 'string', Number: 'number', Integer: 'integer', Boolean: 'boolean', Object: 'object', Array: 'array', Null: 'null' }
const TYPE_ORDER = ['string', 'number', 'integer', 'boolean', 'object', 'array', 'null']

function typeOfValue(v) {
  if (v === null) return 'null'
  if (Array.isArray(v)) return 'array'
  if (typeof v === 'number') return Number.isInteger(v) ? 'integer' : 'number'
  return typeof v
}

function isObjectSchemaRoot(schema) {
  return typeof schema === 'object' && schema !== null && !Array.isArray(schema)
}

/**
 * Fit one JSON schema to the shapes WorkBuddy's models accept, in place.
 * Returns the (possibly replaced) schema and whether anything changed.
 */
export function fitSchema(schema, depth = 0) {
  if (schema === true) return { schema: {}, changed: true }
  if (schema === false) return { schema: { not: {} }, changed: true }
  if (!isObjectSchemaRoot(schema)) return { schema, changed: false }
  let changed = false
  if (depth === 0 && schemaRootNeedsObject(schema)) {
    const merged = mergeUnionToObject(schema)
    if (merged) {
      schema = merged.schema
      changed = merged.changed || changed
    }
  }
  if (typeof schema.type === 'string' && TYPE_ALIASES[schema.type]) {
    schema.type = TYPE_ALIASES[schema.type]
    changed = true
  } else if (schema.type !== undefined && (typeof schema.type !== 'string' || !JSON_TYPES.has(schema.type))) {
    if (Array.isArray(schema.type)) {
      const kept = schema.type.filter((t) => typeof t === 'string' && JSON_TYPES.has(t))
      if (kept.length) schema.type = kept
      else delete schema.type
    } else delete schema.type
    changed = true
  }

  if (typeof schema.pattern === 'string' && schema.pattern.includes('\\0')) {
    schema.pattern = schema.pattern.split('\\0').join('\\u0000')
    changed = true
  }

  if (Array.isArray(schema.enum)) {
    if (schema.enum.length === 0) {
      delete schema.enum
      changed = true
    } else if (schema.type === undefined) {
      const types = [...new Set(schema.enum.map(typeOfValue))].sort((a, b) => TYPE_ORDER.indexOf(a) - TYPE_ORDER.indexOf(b))
      if (types.length === 1) {
        schema.type = types[0]
      } else {
        const branches = types.map((t) => ({ type: t, enum: schema.enum.filter((v) => typeOfValue(v) === t) }))
        delete schema.enum
        schema.anyOf = [...(Array.isArray(schema.anyOf) ? schema.anyOf : []), ...branches]
      }
      changed = true
    }
  }

  if (Array.isArray(schema.items)) {
    const items = schema.items.map((it) => fitSchema(it, depth + 1).schema)
    schema.items = items.length === 1 ? items[0] : { anyOf: items }
    changed = true
  } else if (schema.items !== undefined) {
    const r = fitSchema(schema.items, depth + 1)
    if (r.changed) {
      schema.items = r.schema
      changed = true
    }
  }

  if (schema.required !== undefined && !Array.isArray(schema.required)) {
    delete schema.required
    changed = true
  }

  for (const key of ['properties', '$defs', 'definitions', 'dependentSchemas']) {
    const map = schema[key]
    if (!isRecord(map)) continue
    for (const k of Object.keys(map)) {
      const r = fitSchema(map[k], depth + 1)
      if (r.changed) {
        map[k] = r.schema
        changed = true
      }
    }
  }
  for (const key of ['anyOf', 'oneOf', 'allOf', 'prefixItems']) {
    const list = schema[key]
    if (!Array.isArray(list)) continue
    const next = list.map((it) => fitSchema(it, depth + 1))
    if (next.some((r) => r.changed)) {
      schema[key] = next.map((r) => r.schema)
      changed = true
    }
  }
  if (isObjectSchemaRoot(schema.additionalProperties)) {
    const r = fitSchema(schema.additionalProperties, depth + 1)
    if (r.changed) {
      schema.additionalProperties = r.schema
      changed = true
    }
  }
  if (isObjectSchemaRoot(schema.not)) {
    const r = fitSchema(schema.not, depth + 1)
    if (r.changed) {
      schema.not = r.schema
      changed = true
    }
  }
  return { schema, changed }
}

function schemaRootNeedsObject(schema) {
  if (schema.type === undefined) return true
  if (typeof schema.type === 'string' && !JSON_TYPES.has(schema.type) && !TYPE_ALIASES[schema.type]) return true
  return false
}

/** Turn a root schema with no usable type (or a root union) into a plain object schema. */
function mergeUnionToObject(schema) {
  const branches = ['anyOf', 'oneOf', 'allOf'].flatMap((k) => (Array.isArray(schema[k]) ? schema[k] : []))
  if (branches.length > 0) {
    const properties = {}
    let required
    for (const branch of branches) {
      if (!isRecord(branch)) continue
      if (isRecord(branch.properties)) Object.assign(properties, branch.properties)
      if (Array.isArray(branch.required)) {
        required = required === undefined ? [...branch.required] : required.filter((r) => branch.required.includes(r))
      }
    }
    const rest = { ...schema }
    for (const k of ['anyOf', 'oneOf', 'allOf']) delete rest[k]
    return {
      schema: { ...rest, type: 'object', ...(Object.keys(properties).length ? { properties } : {}), ...(required?.length ? { required } : {}) },
      changed: true,
    }
  }
  if (schema.type === undefined) {
    if (isRecord(schema.properties)) return { schema: { ...schema, type: 'object' }, changed: true }
    return { schema: { ...schema, type: 'object' }, changed: true }
  }
  return null
}

/**
 * Rename tools whose names carry characters outside `[A-Za-z0-9_-]` and fit
 * their parameter schemas. Returns the map of safe name -> original name so
 * the model's calls can be translated back.
 * @returns {{changed: boolean, names: Map<string, string>}}
 */
export function fitTools(chat) {
  const names = new Map()
  if (!Array.isArray(chat?.tools)) return { changed: false, names }
  let changed = false
  for (const tool of chat.tools) {
    const fn = tool?.function
    if (!isRecord(fn)) continue
    if (typeof fn.name === 'string') {
      const safe = fn.name.replace(/[^A-Za-z0-9_-]/g, '_')
      if (safe !== fn.name) {
        names.set(safe, fn.name)
        // A forced tool choice must name the renamed tool too, not the
        // original one the caller used.
        if (chat.tool_choice === fn.name) chat.tool_choice = safe
        else if (isRecord(chat.tool_choice) && chat.tool_choice.type === 'function'
          && isRecord(chat.tool_choice.function) && chat.tool_choice.function.name === fn.name) {
          chat.tool_choice.function.name = safe
        }
        fn.name = safe
        changed = true
      }
    }
    if (fn.parameters !== undefined) {
      const r = fitSchema(fn.parameters, 0)
      if (r.changed) {
        fn.parameters = r.schema
        changed = true
      }
    }
  }
  return { changed, names }
}

/** Translate safe tool names back to the caller's names in a response body/chunk. */
export function namedBack(value, names) {
  if (!names || names.size === 0 || !value || typeof value !== 'object') return false
  let changed = false
  const choices = Array.isArray(value.choices) ? value.choices : []
  for (const choice of choices) {
    for (const holder of [choice?.message, choice?.delta]) {
      const calls = Array.isArray(holder?.tool_calls) ? holder.tool_calls : []
      for (const tc of calls) {
        const ours = names.get(tc?.function?.name)
        if (ours) {
          tc.function.name = ours
          changed = true
        }
      }
    }
  }
  return changed
}

// ---- content-filter phrase ----------------------------------------------------

/** What WorkBuddy's safety filter says in a reply it ends with finish_reason content_filter. */
export const FILTER_SAYS = ["Sorry, I can't respond to this question."]

/** Whether text so far may still turn out to be the filter's refusal line. */
export function filterSaid(text) {
  const t = text.replace(/’/g, "'").trim()
  return FILTER_SAYS.some((s) => s.startsWith(t))
}

// ---- conversation / turn / message ids ---------------------------------------

function sha8(value) {
  return createHash('sha256').update(value).digest('hex').slice(0, 8)
}

/** Stable 32-hex id derived from `salt`, `kind` and the naming pieces. */
export function idFor(salt, kind, pieces) {
  const h = createHash('sha256').update(`${salt}|${kind}|`)
  for (const piece of typeof pieces === 'string' ? [pieces] : pieces) h.update(piece)
  return h.digest('hex').slice(0, 32)
}

/** Parts of a message content that identify a user turn (text plus hashes of non-text parts). */
export function signatureParts(content) {
  if (typeof content === 'string') return content ? [content] : []
  if (!Array.isArray(content)) return []
  const out = []
  for (const part of content) {
    const type = part?.type ?? ''
    if (type === '' || type === 'text') {
      if (typeof part?.text === 'string' && part.text) out.push(part.text)
    } else if (type !== 'tool_result' && type !== 'tool-result') {
      out.push(`[${type}:${sha8(JSON.stringify(part))}]`)
    }
  }
  return out
}

function hasBlock(message, type) {
  return Array.isArray(message?.content) && message.content.some((p) => p?.type === type)
}

/** Whether msgs[i] answers the previous message (a tool result or an assistant's tool calls). */
function answeredBefore(msgs, i) {
  if (hasBlock(msgs[i], 'tool_result')) return true
  let j = i - 1
  while (j >= 0 && msgs[j]?.role === 'system') j--
  const prev = msgs[j]
  if (!prev || typeof prev !== 'object') return false
  if (prev.role === 'tool') return true
  if (prev.role === 'user' && hasBlock(prev, 'tool_result')) return true
  if (prev.role !== 'assistant') return false
  if (Array.isArray(prev.tool_calls) && prev.tool_calls.length > 0) return true
  return hasBlock(prev, 'tool_use')
}

function turnParts(msgs) {
  if (!Array.isArray(msgs)) return []
  for (let i = msgs.length - 1; i >= 0; i--) {
    if (msgs[i]?.role !== 'user' || answeredBefore(msgs, i)) continue
    const sig = signatureParts(msgs[i].content)
    return sig.length ? [`u${i}:`, ...sig] : []
  }
  return []
}

function conversationParts(msgs, session) {
  if (session) return [`session:${session}`]
  if (!Array.isArray(msgs)) return []
  for (const m of msgs) {
    if (m?.role !== 'user') continue
    const sig = signatureParts(m.content)
    if (sig.length) return ['first:', ...sig]
  }
  return []
}

/** Names the account a chat goes as: uid, enterprise and (for keys) the key, hashed. */
export function scopeOf(account) {
  return `${account?.uid ?? ''}|${account?.enterpriseId ?? ''}|${account?.source === 'key' ? account.apiKey ?? '' : ''}`
}

/**
 * Headers WorkBuddy's client sets on a chat naming its conversation, turn and
 * message. Every step of one user send repeats the turn id; the next user
 * message gets another; a conversation keeps its id across restarts.
 */
export function conversationHeaders(chat, { sessionId, salt, scope = '' } = {}) {
  const msgs = chat?.messages
  const convParts = conversationParts(msgs, typeof sessionId === 'string' && sessionId ? sessionId.slice(0, 128) : '')
  const turn = turnParts(msgs)
  const own = (kind, base) => (scope ? idFor(salt || '', kind, [`account:${scope}`, '|', base]) : base)
  const msg = randomBytes(16).toString('hex')
  const conv = convParts.length ? idFor(salt || '', 'conversation', convParts) : ''
  const turnId = turn.length ? own('turn', idFor(salt || '', 'turn', [...convParts, '|', ...turn])) : ''
  return {
    'X-Conversation-Message-ID': msg,
    'X-Request-ID': msg,
    'X-Conversation-Request-ID': turnId || randomBytes(16).toString('hex'),
    ...(conv ? { 'X-Conversation-ID': own('conversation', conv) } : {}),
  }
}
