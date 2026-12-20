/**
 * dsh-workbuddy-direct — WorkBuddy (China build) and WorkBuddy AI
 * (international build) as DeepSeek Harness model providers.
 */

import type { Context } from '@deepseek-ai/cordis'
import type Schema from '@deepseek-ai/schemastery'
import type { GenerateOptions, LlmModelInfo, LlmProviderInfo, LlmResolvedModelInfo, StreamChunk } from '@deepseek-ai/dsh-llm'
import { LlmAdapter } from '@deepseek-ai/dsh-llm'

export type WorkBuddyProvider = 'workbuddy' | 'workbuddy-ai'

export interface WorkBuddyGatewayConfig {
  /** Run a local OpenAI-compatible reverse proxy inside DSH. Default `false`. */
  enabled?: boolean
  /** Address the gateway listens on. Default `127.0.0.1`. */
  host?: string
  /** Port the gateway listens on. Default `8787`. */
  port?: number
  /** Bearer key clients must present; empty means loopback-only access without a key. */
  apiKey?: string
  /** Route used for bare model ids: `workbuddy` or `workbuddy-ai`. Default `workbuddy`. */
  defaultProvider?: WorkBuddyProvider
}

export interface Config {
  /** Path of the WorkBuddy sign-in store (default `$DSH_HOME/workbuddy/auth.json`, or `$DSH_WORKBUDDY_AUTH`). */
  authFile?: string
  /** Rewrite harness names in prompts so WorkBuddy does not reject them as an unapproved client (11128). Default `true`. */
  hideHarnessName?: boolean
  /** Deadline for one WorkBuddy streaming chat request, in milliseconds. Default `1200000`. */
  requestTimeoutMs?: number
  /** How long a live `/v3/config` model list is cached, in milliseconds. Default `300000`. */
  catalogTtlMs?: number
  /** Optional local OpenAI-compatible reverse proxy for WorkBuddy. */
  gateway?: WorkBuddyGatewayConfig
}

export interface WorkBuddyAdapterOptions {
  authFile: string
  stateFile: string
  catalog: {
    list(provider: string, opts?: { refresh?: boolean; signal?: AbortSignal }): Promise<LlmModelInfo[]>
    entry(provider: string, modelId: string, opts?: { refresh?: boolean; signal?: AbortSignal }): Promise<{
      id: string
      name?: string
      description?: string
      images?: boolean
      efforts?: string[]
      defaultEffort?: string
      contextWindow?: number
      maxOutputTokens?: number
    }>
  }
  env?: Record<string, string | undefined>
  fetchImpl?: typeof fetch
  timeoutMs?: number
  hideHarnessName?: boolean
  attachments?: () => unknown
}

/** LLM adapter serving both provider routes. */
export declare class WorkBuddyAdapter extends LlmAdapter {
  constructor(options: WorkBuddyAdapterOptions)
  providerInfo(provider: string): LlmProviderInfo
  listModels(provider: string): Promise<readonly LlmModelInfo[]>
  resolveModel(provider: string, model: string, signal?: AbortSignal): Promise<LlmResolvedModelInfo>
  stream(options: GenerateOptions): AsyncIterable<StreamChunk>
}

export declare const name: 'workbuddy'
export declare const inject: ['llm']
export declare const Config: Schema<Config>
export declare const PROVIDERS: readonly WorkBuddyProvider[]
export declare function apply(ctx: Context, config?: Config): void
