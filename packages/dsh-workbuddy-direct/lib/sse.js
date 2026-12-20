// Minimal Server-Sent Events reader for WorkBuddy's streaming responses.

/**
 * Yield the JSON payload of each `data:` SSE event from a fetch response body.
 * Comment lines and malformed JSON payloads are skipped; `[DONE]` ends the
 * stream. The reader is released when iteration ends or the signal aborts.
 * @param {ReadableStream<Uint8Array>} body
 * @param {{signal?: AbortSignal}} [options]
 * @returns {AsyncGenerator<object>}
 */
export async function* sseEvents(body, options = {}) {
  const { signal } = options
  if (!body) return
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  let finished = false
  try {
    for (;;) {
      if (signal?.aborted) throw signal.reason ?? new DOMException('The operation was aborted.', 'AbortError')
      const { done, value } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, '\n')
      let boundary
      while ((boundary = buffer.indexOf('\n\n')) !== -1) {
        const raw = buffer.slice(0, boundary)
        buffer = buffer.slice(boundary + 2)
        const payload = eventData(raw)
        if (payload === null) continue
        if (payload === '[DONE]') {
          finished = true
          return
        }
        const parsed = tryParse(payload)
        if (parsed !== undefined) yield parsed
      }
    }
    buffer += decoder.decode()
    const rest = eventData(buffer)
    if (rest !== null && rest !== '[DONE]') {
      const parsed = tryParse(rest)
      if (parsed !== undefined) yield parsed
    }
  } finally {
    if (!finished) {
      try {
        await reader.cancel()
      } catch {
        // stream already closed
      }
    }
    try {
      reader.releaseLock()
    } catch {
      // already released
    }
  }
}

function eventData(block) {
  const lines = block.split('\n')
  const data = []
  for (const line of lines) {
    if (line.startsWith(':')) continue
    if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''))
  }
  if (data.length === 0) return null
  const payload = data.join('\n').trim()
  return payload === '' ? null : payload
}

function tryParse(text) {
  try {
    const value = JSON.parse(text)
    return value && typeof value === 'object' ? value : undefined
  } catch {
    return undefined
  }
}
