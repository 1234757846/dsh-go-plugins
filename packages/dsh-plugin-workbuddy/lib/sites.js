// Site definitions for the two WorkBuddy builds this plugin talks to:
//
//   - workbuddy:    the China build (CodeBuddy plan), API at copilot.tencent.com
//   - workbuddy-ai: the international build (WorkBuddy AI), API at www.workbuddy.ai
//
// Both builds expose the same HTTP surface:
//   * POST /v2/plugin/auth/state  -> { state, authUrl }        (browser sign-in)
//   * GET  /v2/plugin/auth/token  -> tokens, polled until ready
//   * POST /v2/plugin/auth/token/refresh -> rotated tokens
//   * GET  /v2/plugin/login/account -> { uid, nickname, enterpriseId, ... }
//   * GET  /v3/config             -> the account's model catalog
//   * POST /v2/chat/completions   -> OpenAI-style streaming chat (SSE only)
//
// Every authenticated request must look like WorkBuddy's own desktop CLI:
// `User-Agent: WorkBuddy/<app> <appName>/<app> CLI/<cli>` (anything else is
// refused with error 10085), `X-Product: SaaS`, `X-IDE-Type: WorkBuddy`,
// `Authorization: Bearer <access token>`, `X-User-Id` and `X-Domain`.

/** Provider routes this plugin registers with the DeepSeek Harness LLM service. */
export const PROVIDERS = ['workbuddy', 'workbuddy-ai']

/** Default desktop/CLI versions each build's requests identify as. */
export const SITES = {
  workbuddy: {
    id: 'workbuddy',
    name: 'WorkBuddy',
    displayName: 'WorkBuddy（国内版）',
    endpoint: 'https://copilot.tencent.com',
    platform: 'workbuddy',
    appName: 'WorkBuddy',
    app: '5.13.2',
    cli: '2.185.0',
    keysPage: 'https://www.workbuddy.cn/profile/keys',
    locale: 'zh',
    // Model ids whose images this build drops even when /v3/config says they take them.
    noImages: [],
    // Fallback catalog used before sign-in, when /v3/config fails, and for
    // API keys that may not read /v3/config (anything not starting with ck_/pt_).
    staticModels: [
      { id: 'auto', name: 'Auto', contextWindow: 168000 },
      { id: 'hy4-preview-f', name: 'Hy4 preview', contextWindow: 1000000, efforts: ['high'] },
      { id: 'hy3', name: 'Hy3', contextWindow: 192000, efforts: ['low', 'high'] },
      { id: 'hy3-x', name: 'Hy3-X', contextWindow: 192000, efforts: ['low', 'high'] },
      { id: 'deepseek-v4.1-flash', name: 'Deepseek-V4.1-Flash', contextWindow: 1000000, maxOutputTokens: 128000, efforts: ['none', 'low', 'high', 'max'], defaultEffort: 'high' },
      { id: 'glm-5.3', name: 'GLM-5.3', contextWindow: 1000000, efforts: ['low', 'high', 'max'] },
      { id: 'glm-5.3-flash', name: 'GLM-5.3-Flash', contextWindow: 1000000, maxOutputTokens: 131072, efforts: ['low', 'high', 'max'] },
      { id: 'glm-5.2', name: 'GLM-5.2', contextWindow: 1000000, efforts: ['high', 'xhigh'] },
      { id: 'glm-5.1', name: 'GLM-5.1', contextWindow: 200000 },
      { id: 'glm-5v-turbo', name: 'GLM-5v-Turbo', contextWindow: 200000 },
      { id: 'minimax-m3', name: 'MiniMax-M3', contextWindow: 512000 },
      { id: 'kimi-k3-1', name: 'Kimi-K3', contextWindow: 1000000, efforts: ['low', 'high', 'xhigh'] },
      { id: 'kimi-k2.7', name: 'Kimi-K2.7-Code', contextWindow: 256000 },
      { id: 'kimi-k2.6', name: 'Kimi-K2.6', contextWindow: 256000 },
      { id: 'deepseek-v4-pro', name: 'Deepseek-V4-Pro', contextWindow: 1000000, maxOutputTokens: 128000, efforts: ['none', 'high', 'xhigh'] },
    ],
  },
  'workbuddy-ai': {
    id: 'workbuddy-ai',
    name: 'WorkBuddy AI',
    displayName: 'WorkBuddy AI（国际版）',
    endpoint: 'https://www.workbuddy.ai',
    platform: 'workbuddy-ai',
    appName: 'workbuddy-ai',
    app: '5.12.5',
    cli: '2.181.0',
    keysPage: 'https://www.workbuddy.ai/profile/keys',
    locale: 'en',
    noImages: ['glm-5.3', 'glm-5.2'],
    staticModels: [
      { id: 'default-model', name: 'Default', contextWindow: 176000, maxOutputTokens: 24000 },
      { id: 'fast-model', name: 'Fast', contextWindow: 200000, maxOutputTokens: 32000 },
      { id: 'balanced-model', name: 'Balanced', contextWindow: 256000 },
      { id: 'primary-model', name: 'Primary', contextWindow: 272000, maxOutputTokens: 72000 },
      { id: 'deep-model', name: 'Deep', contextWindow: 176000 },
      { id: 'gpt-5.5', name: 'GPT-5.5', contextWindow: 1000000 },
      { id: 'gpt-5.4', name: 'GPT-5.4', contextWindow: 272000 },
      { id: 'gpt-5.3-codex', name: 'GPT-5.3-Codex', contextWindow: 272000 },
      { id: 'gemini-3.1-pro', name: 'Gemini-3.1-Pro', contextWindow: 400000 },
      { id: 'gemini-3.5-flash', name: 'Gemini-3.5-Flash', contextWindow: 1000000, maxOutputTokens: 65536 },
      { id: 'glm-5.3', name: 'GLM-5.3', contextWindow: 1000000, efforts: ['low', 'high', 'max'] },
      { id: 'glm-5.2', name: 'GLM-5.2', contextWindow: 1000000, maxOutputTokens: 48000, efforts: ['high', 'xhigh'] },
      { id: 'hy3', name: 'Hy3', contextWindow: 192000, maxOutputTokens: 64000, efforts: ['low', 'high'] },
      { id: 'kimi-k3', name: 'Kimi-K3', contextWindow: 1000000, maxOutputTokens: 32000 },
      { id: 'kimi-k2.6', name: 'Kimi-K2.6', contextWindow: 256000 },
      { id: 'minimax-m3', name: 'MiniMax-M3', contextWindow: 512000 },
    ],
  },
}

const VERSION_TEXT = /^\d+\.\d+\.\d+$/

/**
 * Desktop app and bundled CLI versions a build's requests identify as.
 * `WORKBUDDY_APP_VERSION` / `WORKBUDDY_CLI_VERSION` (China build) and
 * `WORKBUDDY_AI_APP_VERSION` / `WORKBUDDY_AI_CLI_VERSION` (international
 * build) override the defaults when WorkBuddy moves on to a newer client.
 * Values that are not `x.y.z` are ignored.
 */
export function clientVersions(site, env = process.env) {
  const ai = site.id === 'workbuddy-ai'
  const appEnv = ai ? 'WORKBUDDY_AI_APP_VERSION' : 'WORKBUDDY_APP_VERSION'
  const cliEnv = ai ? 'WORKBUDDY_AI_CLI_VERSION' : 'WORKBUDDY_CLI_VERSION'
  const pick = (name, fallback) => {
    const forced = typeof env?.[name] === 'string' ? env[name].trim() : ''
    return VERSION_TEXT.test(forced) ? forced : fallback
  }
  return { app: pick(appEnv, site.app), cli: pick(cliEnv, site.cli) }
}

/** Resolve a site definition from a provider route or site id. */
export function siteOf(id) {
  return SITES[id] ?? null
}

/** Sites that are currently logged in / configured, in provider order. */
export function allSites() {
  return PROVIDERS.map((id) => SITES[id])
}

/** The User-Agent WorkBuddy's own CLI sends its API calls with. */
export function cliUserAgent(site, env = process.env) {
  const v = clientVersions(site, env)
  return `WorkBuddy/${v.app} ${site.appName}/${v.app} CLI/${v.cli}`
}

/**
 * Hosts of cloud-hosted enterprises whose sign-in names that host as its
 * domain; such an account's API lives at `https://<domain>` rather than at
 * the build's own endpoint. Tencent's own iOA host stays on the build endpoint.
 */
const CLOUD_HOSTED = [
  /^[a-z0-9-]+\.sso\.copilot\.tencent\.com$/,
  /^[a-z0-9-]+\.copilot\.qq\.com$/,
  /^[a-z0-9-]+\.sso\.codebuddy\.cn$/,
]
const IOA_HOSTS = new Set(['tencent.sso.copilot.tencent.com', 'tencent.sso.codebuddy.cn'])

/** The API origin one account's requests go to. */
export function endpointOf(site, account) {
  const domain = typeof account?.domain === 'string' ? account.domain.trim().toLowerCase() : ''
  if (!domain || IOA_HOSTS.has(domain) || account?.source === 'key') return site.endpoint
  return CLOUD_HOSTED.some((re) => re.test(domain)) ? `https://${domain}` : site.endpoint
}

/** The `X-Domain` header value for an account. */
export function domainOf(site, account) {
  return account?.domain || new URL(site.endpoint).host
}

/** Headers that keep WorkBuddy's auth middleware from requiring a login. */
export const NO_AUTH_HEADERS = {
  'X-No-Authorization': 'true',
  'X-No-User-Id': 'true',
  'X-No-Enterprise-Id': 'true',
  'X-No-Department-Info': 'true',
}
