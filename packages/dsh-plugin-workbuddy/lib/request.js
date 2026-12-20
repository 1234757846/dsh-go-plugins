// Build WorkBuddy chat-completion request bodies from DeepSeek Harness
// `GenerateOptions` (and normalize plain OpenAI-style bodies for the gateway).

function isRecord(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v)
}

function blockText(blocks, separator = '\n\n') {
  if (typeof blocks === 'string') return blocks
  if (!Array.isArray(blocks)) return ''
  return blocks
    .filter((b) => b?.type === 'text' && typeof b.text === 'string' && b.text.length > 0)
    .map((b) => b.text)
    .join(separator)
}

function imagePlaceholder(attachment) {
  const name = attachment?.name || attachment?.attachmentId || 'image'
  const dims = attachment?.width && attachment?.height ? ` ${attachment.width}x${attachment.height}` : ''
  return `[image: ${name}${dims}]`
}

async function imagePart(block, context) {
  const attachment = block?.attachment
  if (!attachment) return { type: 'text', text: '[image]' }
  if (block.offloaded === true) return { type: 'text', text: `[image omitted: ${attachment.name || attachment.attachmentId}]` }
  const store = context.attachments
  if (!store || typeof store.readImageRequest !== 'function') return { type: 'text', text: imagePlaceholder(attachment) }
  try {
    const target = {
      width: attachment.width,
      height: attachment.height,
      maxImageBytes: Math.max(attachment.bytes ?? 1, 1),
      imageTargetBytes: Math.max(attachment.bytes ?? 1, 1),
    }
    const version = await store.readImageRequest(attachment, target, context.signal)
    const b64 = Buffer.from(version.data).toString('base64')
    return { type: 'image_url', image_url: { url: `data:${version.mediaType || attachment.mediaType};base64,${b64}` } }
  } catch {
    return { type: 'text', text: imagePlaceholder(attachment) }
  }
}

async function contentParts(blocks, context) {
  const parts = []
  for (const block of Array.isArray(blocks) ? blocks : []) {
    if (!block || typeof block !== 'object') continue
    if (block.type === 'text') {
      if (typeof block.text === 'string' && block.text.length > 0) parts.push({ type: 'text', text: block.text })
    } else if (block.type === 'image') {
      parts.push(await imagePart(block, context))
    } else if (block.type === 'file') {
      const a = block.attachment
      parts.push({ type: 'text', text: `[file: ${a?.name || a?.attachmentId || 'file'}]` })
    }
  }
  return parts
}

function partsToContent(parts, separator = '\n') {
  if (parts.length === 0) return ''
  if (parts.every((p) => p.type === 'text')) return parts.map((p) => p.text).join(separator)
  return parts
}

function assistantMessage(message) {
  const blocks = Array.isArray(message.content) ? message.content : []
  const text = blockText(blocks, '\n')
  const reasoning = blocks
    .filter((b) => b?.type === 'reasoning' && typeof b.text === 'string' && b.text.length > 0)
    .map((b) => b.text)
    .join('\n')
  const calls = blocks
    .filter((b) => b?.type === 'tool-call')
    .map((b) => ({
      id: String(b.id ?? ''),
      type: 'function',
      function: {
        name: String(b.name ?? ''),
        arguments: typeof b.arguments === 'string' ? b.arguments : JSON.stringify(b.arguments ?? {}),
      },
    }))
  const out = { role: 'assistant', content: text === '' && calls.length > 0 ? null : text }
  if (reasoning) out.reasoning = reasoning
  if (calls.length > 0) out.tool_calls = calls
  const extra = message.source?.replayState?.response?.extraFields
  if (isRecord(extra) && Object.keys(extra).length > 0) out.extra_fields = structuredClone(extra)
  return out
}

/**
 * Convert one DSH `GenerateOptions` request into a WorkBuddy chat body.
 * @param {object} options - DSH GenerateOptions
 * @param {{attachments?: object, signal?: AbortSignal, effort?: string, defaultEffort?: string}} [context]
 */
export async function buildChatFromGenerateOptions(options, context = {}) {
  const messages = []
  if (typeof options.system === 'string' && options.system.length > 0) {
    messages.push({ role: 'system', content: options.system })
  }
  for (const message of Array.isArray(options.messages) ? options.messages : []) {
    if (!message || typeof message !== 'object') continue
    const blocks = Array.isArray(message.content)
      ? message.content
      : typeof message.content === 'string' ? [{ type: 'text', text: message.content }] : []
    if (message.role === 'system' || message.role === 'developer') {
      const text = blockText(blocks, '\n\n')
      if (text.length > 0) messages.push({ role: 'system', content: text })
      continue
    }
    if (message.role === 'user') {
      const parts = await contentParts(blocks, { ...context, signal: context.signal })
      messages.push({ role: 'user', content: partsToContent(parts, '\n') })
      continue
    }
    if (message.role === 'assistant') {
      messages.push(assistantMessage(message))
      continue
    }
    if (message.role === 'tool') {
      const parts = await contentParts(blocks, { ...context, signal: context.signal })
      messages.push({
        role: 'tool',
        tool_call_id: String(message.toolCallId ?? message.source?.callId ?? ''),
        content: partsToContent(parts, '\n'),
      })
    }
  }

  const chat = { model: String(options.model ?? ''), messages, stream: true }
  if (Number.isFinite(options.maxTokens) && options.maxTokens > 0) chat.max_tokens = Math.trunc(options.maxTokens)
  if (typeof options.temperature === 'number' && Number.isFinite(options.temperature)) chat.temperature = options.temperature
  if (Array.isArray(options.stop) && options.stop.length > 0) chat.stop = options.stop.map(String)

  const tools = Array.isArray(options.tools) ? options.tools : []
  const declared = tools.filter((t) => t && typeof t.name === 'string' && t.name.length > 0)
  if (declared.length > 0) {
    chat.tools = declared.map((t) => ({
      type: 'function',
      function: {
        name: t.name,
        description: typeof t.description === 'string' ? t.description : '',
        parameters: isRecord(t.parameters) || t.parameters === true || t.parameters === false
          ? t.parameters
          : { type: 'object', properties: {} },
      },
    }))
  }

  const effort = context.effort ?? (typeof options.reasoningEffort === 'string' ? options.reasoningEffort : undefined)
  if (effort) {
    const isDefault = context.defaultEffort !== undefined && effort === context.defaultEffort && context.effort === undefined
    // WorkBuddy doesn't think without an explicit effort, but a tiny output
    // budget (title/classification asks) would be spent entirely on thinking.
    const small = Number.isFinite(chat.max_tokens) && chat.max_tokens > 0 && chat.max_tokens <= 1024
    if (!(isDefault && small)) chat.reasoning_effort = effort
  }
  return chat
}

/**
 * Normalize an OpenAI-style chat body (gateway input) for WorkBuddy:
 * `max_completion_tokens` -> `max_tokens`, `developer` -> `system`, prior
 * assistant `reasoning_content`/`reasoning_details` -> `reasoning`, tools
 * kept as given. The body is mutated in place and returned.
 */
export function normalizeOpenAIChat(body) {
  if (!isRecord(body)) return body
  if (body.max_completion_tokens !== undefined) {
    if (body.max_tokens === undefined) body.max_tokens = body.max_completion_tokens
    delete body.max_completion_tokens
  }
  const messages = Array.isArray(body.messages) ? body.messages : []
  for (const m of messages) {
    if (!isRecord(m)) continue
    if (m.role === 'developer') m.role = 'system'
    if (m.role === 'assistant') {
      const reasoning = typeof m.reasoning_content === 'string' && m.reasoning_content
        ? m.reasoning_content
        : Array.isArray(m.reasoning_details)
          ? m.reasoning_details.map((d) => (typeof d?.text === 'string' ? d.text : typeof d?.summary === 'string' ? d.summary : '')).join('')
          : ''
      if (reasoning && !(typeof m.reasoning === 'string' && m.reasoning)) m.reasoning = reasoning
      delete m.reasoning_content
      delete m.reasoning_details
    }
  }
  return body
}
