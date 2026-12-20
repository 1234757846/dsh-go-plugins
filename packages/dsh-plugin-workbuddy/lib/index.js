// dsh-plugin-workbuddy — DeepSeek Harness LLM adapter plugin.
//
// Registers two provider routes against `ctx.llm`:
//   * `workbuddy`    — the China build  (https://copilot.tencent.com)
//   * `workbuddy-ai` — the international build (https://www.workbuddy.ai)
//
// Each route is backed by the signed-in WorkBuddy account for that build
// (see `dsh-workbuddy login --site <workbuddy|workbuddy-ai>`). The adapter
// translates DSH `GenerateOptions` into WorkBuddy's gzipped OpenAI-style chat
// request, follows its retry ladder (401 refresh, 11128 channel check, 11153
// trailing user turn), and translates the SSE stream back into DSH
// `StreamChunk`s. A small OpenAI-compatible reverse proxy can be mounted with
// `gateway.enabled`.

import { LlmAdapter, LlmError } from '@deepseek-ai/dsh-llm'
import Schema from '@deepseek-ai/schemastery'
import { PROVIDERS, siteOf } from './sites.js'
import { defaultPaths, expandHome, stateFileFor } from './store.js'
import { createCatalog, effortName } from './catalog.js'
import { buildChatFromGenerateOptions } from './request.js'
import { openChatStream } from './chat.js'
import { translateWorkBuddyStream } from './stream.js'
import { failureCodeOf, statusOf, requestIdOf } from './errors.js'
import { createGateway } from './gateway.js'

export const name = 'workbuddy'

export const inject = ['llm']

/**
 * Plugin configuration.
 *
 * `authFile` defaults to `$DSH_HOME/workbuddy/auth.json` (or
 * `$DSH_WORKBUDDY_AUTH`). `hideHarnessName` lets the adapter reword the
 * harness's identity in prompts so WorkBuddy's channel check (11128) passes.
 * `gateway` mounts a local OpenAI-compatible reverse proxy while DSH runs.
 */
export const Config = Schema.object({
  authFile: Schema.string()
    .description('Path of the WorkBuddy sign-in store (default: $DSH_HOME/workbuddy/auth.json, or $DSH_WORKBUDDY_AUTH).'),
  hideHarnessName: Schema.boolean()
    .default(true)
    .description('Rewrite harness names in prompts so WorkBuddy does not reject them as an unapproved client (11128).'),
  requestTimeoutMs: Schema.number()
    .default(1200000)
    .description('Deadline for one WorkBuddy streaming chat request, in milliseconds.'),
  catalogTtlMs: Schema.number()
    .default(300000)
    .description('How long a live /v3/config model list is cached, in milliseconds.'),
  gateway: Schema.object({
    enabled: Schema.boolean().default(false).description('Run a local OpenAI-compatible reverse proxy inside DSH.'),
    host: Schema.string().default('127.0.0.1').description('Address the gateway listens on.'),
    port: Schema.number().default(8787).description('Port the gateway listens on.'),
    apiKey: Schema.string().default('').description('Bearer key clients must present; empty means loopback-only access without a key.'),
    defaultProvider: Schema.string().default('workbuddy').description('Route used for bare model ids: workbuddy or workbuddy-ai.'),
  })
    .description('Optional local OpenAI-compatible reverse proxy for WorkBuddy.'),
})

/** Wrap any failure in the `LlmError` taxonomy the harness expects. */
function asLlmError(error) {
  if (error instanceof LlmError) return error
  const aborted = error?.name === 'AbortError' || error?.code === 'ABORT_ERR'
  const code = aborted ? 'ABORTED' : failureCodeOf(error)
  const message = (() => {
    const text = typeof error?.message === 'string' ? error.message.trim() : ''
    return text || (aborted ? 'WorkBuddy 请求已取消' : 'WorkBuddy 请求失败')
  })()
  const options = { cause: error }
  const status = statusOf(error)
  if (status !== undefined) options.status = status
  const requestId = requestIdOf(error)
  if (requestId !== undefined) options.requestId = requestId
  try {
    return new LlmError(message, code, options)
  } catch {
    return LlmError.fromFailure({ code: 'UNKNOWN', message }, { cause: error })
  }
}

/**
 * DeepSeek Harness LLM adapter for WorkBuddy's two builds.
 * One instance serves both routes; the route picks the site and its account.
 */
export class WorkBuddyAdapter extends LlmAdapter {
  /**
   * @param {object} options
   * @param {string} options.authFile
   * @param {string} options.stateFile
   * @param {object} options.catalog
   * @param {object} [options.env]
   * @param {Fetch} [options.fetchImpl]
   * @param {number} [options.timeoutMs]
   * @param {boolean} [options.hideHarnessName]
   * @param {() => object | undefined} [options.attachments]
   */
  constructor(options) {
    super()
    this.options = options
  }

  /** @param {string} provider */
  providerInfo(provider) {
    const site = siteOf(provider)
    return { id: provider, name: site ? site.displayName : provider }
  }

  /** @param {string} provider */
  async listModels(provider) {
    if (!siteOf(provider)) return []
    const models = await this.options.catalog.list(provider)
    return models.map((m) => ({ ...m, provider }))
  }

  /**
   * @param {string} provider
   * @param {string} model
   * @param {AbortSignal} [signal]
   */
  async resolveModel(provider, model, signal) {
    const site = siteOf(provider)
    if (!site) {
      throw new LlmError(`没有名为 ${provider} 的 WorkBuddy 提供方路由`, 'NO_ADAPTER')
    }
    const id = String(model ?? '')
    const entry = await this.options.catalog.entry(provider, id, { signal })
    /** @type {object} */
    const info = {
      provider,
      id,
      name: entry.name || id,
      inputModalities: entry.images ? ['text', 'image'] : ['text'],
    }
    if (entry.description) info.description = entry.description
    if (Number.isInteger(entry.contextWindow) && entry.contextWindow > 0) {
      info.context = { contextWindow: entry.contextWindow }
    }
    if (Number.isInteger(entry.maxOutputTokens) && entry.maxOutputTokens > 0) {
      info.defaultMaxTokens = entry.maxOutputTokens
    }
    const efforts = Array.isArray(entry.efforts)
      ? [...new Set(entry.efforts.filter((e) => typeof e === 'string' && e))]
      : []
    if (efforts.length > 0) {
      info.reasoning = {
        efforts: efforts.map((e) => ({ id: e, name: effortName(e) })),
        ...(typeof entry.defaultEffort === 'string' && efforts.includes(entry.defaultEffort)
          ? { defaultEffort: entry.defaultEffort }
          : {}),
      }
    }
    return info
  }

  /**
   * Stream one chat completion.
   * @param {object} options - DSH GenerateOptions
   */
  async *stream(options) {
    const provider = String(options?.provider ?? '')
    const site = siteOf(provider)
    if (!site) {
      throw new LlmError(`没有名为 ${provider} 的 WorkBuddy 提供方路由`, 'NO_ADAPTER')
    }
    const modelId = String(options?.model ?? '')
    let entry = null
    try {
      entry = await this.options.catalog.entry(provider, modelId, { signal: options.signal })
    } catch {
      entry = null
    }
    const attachments = typeof this.options.attachments === 'function' ? this.options.attachments() : undefined
    const chat = await buildChatFromGenerateOptions(options, {
      attachments,
      signal: options.signal,
      defaultEffort: entry?.defaultEffort,
    })

    let opened
    try {
      opened = await openChatStream({
        site,
        authFile: this.options.authFile,
        stateFile: this.options.stateFile,
        chat,
        env: this.options.env,
        fetchImpl: this.options.fetchImpl,
        signal: options.signal,
        timeoutMs: this.options.timeoutMs,
        hideHarnessName: this.options.hideHarnessName !== false,
        sessionId: typeof options.sessionId === 'string' ? options.sessionId : undefined,
      })
    } catch (error) {
      throw asLlmError(error)
    }

    const hasTools = Array.isArray(opened.chat?.tools) && opened.chat.tools.length > 0
    let blocks = 0
    let finished = null
    try {
      for await (const chunk of translateWorkBuddyStream(opened.response, {
        names: opened.names,
        hasTools,
        signal: options.signal,
      })) {
        if (chunk.type === 'block-start') blocks++
        if (chunk.type === 'finish') {
          finished = chunk
          // A stop with nothing streamed is a degenerate completion: report it
          // as EMPTY_RESPONSE so the retry policy can repeat it.
          if (chunk.reason?.kind === 'stop' && blocks === 0) {
            yield {
              type: 'finish',
              reason: {
                kind: 'error',
                failure: {
                  code: 'EMPTY_RESPONSE',
                  message: 'WorkBuddy 正常结束了回复，但没有返回任何内容。',
                },
              },
            }
            continue
          }
        }
        yield chunk
      }
    } catch (error) {
      throw asLlmError(error)
    }
    if (!finished) {
      throw new LlmError('WorkBuddy 的流式响应在结束前中断了', 'STREAM_CLOSED')
    }
  }
}

/**
 * Mount the plugin.
 * @param {object} ctx - Cordis context with `llm`
 * @param {object} config - validated plugin config
 */
export function apply(ctx, config = {}) {
  const env = process.env
  const configuredAuth = typeof config.authFile === 'string' ? config.authFile.trim() : ''
  const authFile = configuredAuth ? expandHome(configuredAuth) : defaultPaths(env).authFile
  const stateFile = stateFileFor(authFile)
  const timeoutMs = Number.isFinite(config.requestTimeoutMs) && config.requestTimeoutMs > 0 ? config.requestTimeoutMs : 1200000
  const ttlMs = Number.isFinite(config.catalogTtlMs) && config.catalogTtlMs > 0 ? config.catalogTtlMs : 300000
  const hideHarnessName = config.hideHarnessName !== false

  const catalog = createCatalog({ authFile, env, ttlMs })
  const adapter = new WorkBuddyAdapter({
    authFile,
    stateFile,
    catalog,
    env,
    timeoutMs,
    hideHarnessName,
    attachments: () => (typeof ctx.get === 'function' ? ctx.get('attachments') : undefined),
  })

  ctx.llm.registerAdapter(PROVIDERS, adapter)

  try {
    const settingsNs = ctx.fiber?.entry?.options?.id ?? 'workbuddy'
    ctx.llm.registerConfigurableProviders(
      PROVIDERS.map((id) => ({
        provider: id,
        displayName: siteOf(id).displayName,
        settingsNs,
        settingsPath: [],
      })),
    )
  } catch {
    // The directory only feeds settings surfaces; the live routes already work.
  }

  const gatewayConfig = config.gateway ?? {}
  if (gatewayConfig.enabled) {
    const gateway = createGateway({
      authFile,
      stateFile,
      catalog,
      env,
      hideHarnessName,
      timeoutMs,
      apiKey: typeof gatewayConfig.apiKey === 'string' ? gatewayConfig.apiKey : '',
      defaultProvider: PROVIDERS.includes(gatewayConfig.defaultProvider) ? gatewayConfig.defaultProvider : 'workbuddy',
    })
    const started = gateway.listen({ host: gatewayConfig.host || '127.0.0.1', port: Number(gatewayConfig.port) || 8787 })
      .then((info) => {
        console.error(`[workbuddy] OpenAI 兼容反代网关已启动：${info.url}/v1`)
        return info
      })
      .catch((error) => {
        console.error(`[workbuddy] 反代网关启动失败：${error?.message || error}`)
        return null
      })
    if (typeof ctx.effect === 'function') {
      ctx.effect(() => () => {
        gateway.close().catch(() => {})
      }, 'workbuddy: OpenAI-compatible gateway')
    } else {
      ctx.on?.('dispose', () => {
        gateway.close().catch(() => {})
      })
    }
    void started
  }
}

export { PROVIDERS }
