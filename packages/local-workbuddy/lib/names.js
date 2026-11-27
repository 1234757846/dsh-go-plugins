// Display names for the gateway's catalog: a Chinese vendor prefix in front of
// the gateway's own wording, so the model picker reads 「智谱 GLM-5.3」 instead
// of 「cn:glm-5.3」. Ids never change — routing keys stay exactly as served.

/** Known ids, spelled the way the console labels them. */
const KNOWN = {
  'cn:auto': '自动路由 Auto',
  'cn:glm-5.3': '智谱 GLM-5.3',
  'cn:glm-5.3-flash': '智谱 GLM-5.3 Flash',
  'cn:glm-5.2': '智谱 GLM-5.2',
  'cn:deepseek-v4.1-flash': 'DeepSeek V4.1 Flash',
  'cn:deepseek-v4-flash': 'DeepSeek V4 Flash',
  'cn:deepseek-v4-pro': 'DeepSeek V4 Pro',
  'cn:kimi-k3-1': 'Kimi K3',
  'cn:kimi-k3.1-pro': 'Kimi K3.1 Pro',
  'cn:kimi-k2.8-preview': 'Kimi K2.8 Preview',
  'cn:minimax-m3.1-flash': 'MiniMax M3.1 Flash',
  'cn:mimo-v2.6-pro': '小米 MiMo-V2.6-Pro',
  'cn:step-5-preview': '阶跃 Step-5 Preview',
  'cn:space-bunny': '极速编码 Space Bunny',
  'cn:hy4': '混元 HY4',
  'cn:hy4std': '混元 HY4 标准版',
  'cn:hy4flash': '混元 HY4 Flash',
  'cn:hy4flash-free': '混元 HY4 Flash 免费',
  'cn:hy4-preview-f': '混元 HY4 Preview',
  'cn:wb-lite': 'WorkBuddy 轻量版',
  'global:auto': '自动路由 Auto',
  'global:default-model': '默认路由',
  'global:balanced-model': '均衡路由',
  'global:fast-model': '快速路由',
  'global:enhance-1.0': '增强 Enhance 1.0',
  'global:glm-5.4': '智谱 GLM-5.4',
  'global:glm-5.3': '智谱 GLM-5.3',
  'global:glm-5.3-flash': '智谱 GLM-5.3 Flash',
  'global:glm-5.2': '智谱 GLM-5.2',
  'global:deepseek-v4.1-flash': 'DeepSeek V4.1 Flash',
  'global:deepseek-v4.1-flash-sg': 'DeepSeek V4.1 Flash 新加坡',
  'global:minimax-m3.1-flash': 'MiniMax M3.1 Flash',
  'global:kimi-k3': 'Kimi K3',
  'global:hy3': '混元 HY3',
  'global:hy4std': '混元 HY4 标准版',
  'global:hy4flash': '混元 HY4 Flash',
  'global:hy4flash-free': '混元 HY4 Flash 免费',
  'global:hy4-preview': '混元 HY4 Preview',
}

/** Prefix rules for ids the console adds later. */
const PREFIXES = [
  [/^（?glm\b/i, '智谱 '],
  [/^deepseek\b/i, 'DeepSeek '],
  [/^kimi\b/i, 'Kimi '],
  [/^minimax\b/i, 'MiniMax '],
  [/^mimo\b/i, '小米 '],
  [/^step\b/i, '阶跃 '],
  [/^hy\d/i, '混元 '],
  [/^hunyuan\b/i, '混元 '],
  [/^qwen\b/i, '通义 '],
  [/^wb\b/i, 'WorkBuddy '],
  [/^gpt\b/i, 'OpenAI '],
  [/^gemini\b/i, '谷歌 '],
  [/^grok\b/i, 'xAI '],
]

/** Drop the realm prefix and space out the hyphens inside a product code. */
function bareName(model) {
  const raw = String(model.name ?? '').trim() || String(model.id ?? '')
  return raw.replace(/^(cn|global):/i, '').replace(/([A-Za-z0-9])-([A-Za-z])/g, '$1 $2')
}

/**
 * The name to show and to store in the profile for one gateway model.
 * @param {{id?: string, name?: string}} model - gateway entry.
 * @returns {string}
 */
export function displayName(model) {
  const id = String(model.id ?? '')
  const known = KNOWN[id]
  if (known !== undefined) return known
  const bare = bareName(model)
  for (const [pattern, prefix] of PREFIXES) {
    if (pattern.test(bare)) return `${prefix}${bare}`
  }
  return bare !== '' ? bare : id
}

/** Thinking levels in the words the console uses. */
const EFFORT = { low: '低', medium: '中', high: '高', xhigh: '极高', max: '最高' }

function contextText(tokens) {
  if (!Number.isInteger(tokens) || tokens <= 0) return ''
  const wan = tokens / 10000
  const shown = Number.isInteger(wan) ? String(wan) : wan.toFixed(1)
  return `${shown} 万上下文`
}

/**
 * The line under a model's name in the panel: price, context, vision, thinking.
 * @param {{credits?: string, contextWindow?: number, images?: boolean, reasoning?: string[]}} model - gateway entry.
 * @returns {string}
 */
export function modelSubtitle(model) {
  const parts = []
  const credits = String(model.credits ?? '').replace(/^x/i, '').trim()
  if (credits !== '') parts.push(`${credits} 倍积分`)
  const context = contextText(model.contextWindow)
  if (context !== '') parts.push(context)
  if (model.images === true) parts.push('支持看图')
  if (Array.isArray(model.reasoning) && model.reasoning.length > 0) {
    parts.push(`思考 ${model.reasoning.map((level) => EFFORT[level] ?? level).join('/')}`)
  }
  return parts.join(' · ') || '网关没标注参数'
}
