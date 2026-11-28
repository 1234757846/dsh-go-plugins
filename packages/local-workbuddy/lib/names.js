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
  'global:glm-5.4': '智谱 GLM-5.4',
  'cn:glm-5.4': '智谱 GLM-5.4',
  'global:quick-answer': '快速回答 Quick Answer',
  'global:auto-chat': '聊天自动 Chat Auto',
  'global:primary-model': '主路由 Primary',
  'global:max-model': '最高性能 Max',
  'global:o4-mini': 'OpenAI o4-mini',
  'cn:hy4': '混元 HY4',
  'cn:hy4std': '混元 HY4 标准版',
  'cn:hy4flash': '混元 HY4 Flash',
  'cn:hy4flash-free': '混元 HY4 Flash',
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
  'global:hy4flash-free': '混元 HY4 Flash',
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

/** The vendor-prefixed name, before the price stamp. */
function baseName(model) {
  const id = String(model.id ?? '')
  const known = KNOWN[id]
  if (known !== undefined) return known
  const bare = bareName(model)
  for (const [pattern, prefix] of PREFIXES) {
    if (pattern.test(bare)) return `${prefix}${bare}`
  }
  return bare !== '' ? bare : id
}

/** "x0.03" → 0.03, "0x" → 0, anything unreadable → null. */
export function creditValue(text) {
  const raw = String(text ?? '').trim().replace(/^x/i, '').replace(/x$/i, '')
  if (raw === '') return null
  const value = Number(raw)
  return Number.isFinite(value) ? value : null
}

/**
 * What this model actually costs. The console lists a price but may bill a
 * promo instead: cn:hy4flash-free says "x0.03" yet runs on a free daily
 * allowance (promo_credits "0x", promo_factor 0). Trust the promo.
 * @param {{credits?: string, promo?: {credits?: string, factor?: number, label?: string, note?: string} | null}} model
 * @returns {{free: boolean, promo: boolean, ratio: number | null, label: string, note: string}}
 */
export function pricingOf(model) {
  const base = creditValue(model?.credits)
  const promo = model?.promo ?? null
  if (promo !== null) {
    const value = creditValue(promo.credits)
    const factor = Number.isFinite(promo.factor) ? promo.factor : value
    if (factor === 0 || value === 0) {
      return {
        free: true,
        promo: true,
        ratio: 0,
        label: typeof promo.label === 'string' ? promo.label : '',
        note: typeof promo.note === 'string' ? promo.note : '',
      }
    }
  }
  return { free: base === 0, promo: false, ratio: base, label: '', note: '' }
}

/**
 * The stamp on the picker line. Only free-ness goes in the name: a list price
 * can disagree with what the account is actually charged, and a name that says
 * "x0.03" next to "限时免费" is exactly the contradiction to avoid. The price
 * belongs in modelSubtitle(), where there is room to say which is which.
 */
function priceStamp(model) {
  const price = pricingOf(model)
  if (!price.free) return ''
  return price.promo ? '限时免费' : '免费'
}

/** 中国 / 国际, from the id's realm prefix. */
function realmOf(model) {
  const id = String(model.id ?? '')
  if (/^cn:/i.test(id)) return '中国'
  if (/^global:/i.test(id)) return '国际'
  return ''
}

/**
 * The name to show and to store in the profile for one gateway model.
 * @param {{id?: string, name?: string}} model - gateway entry.
 * @returns {string}
 */
export function displayName(model) {
  const base = baseName(model)
  const stamp = priceStamp(model)
  return stamp === '' ? base : `${base} · ${stamp}`
}

/**
 * Every display name at once, adding the realm only where the same product is
 * offered twice (cn:glm-5.3 and global:glm-5.3), so the picker stays short.
 * @param {Array} models - gateway entries.
 * @returns {Map<string, string>} id → display name.
 */
export function nameCatalog(models) {
  const list = Array.isArray(models) ? models : []
  const seen = new Map()
  for (const model of list) {
    const base = baseName(model)
    seen.set(base, (seen.get(base) ?? 0) + 1)
  }
  const names = new Map()
  for (const model of list) {
    const base = baseName(model)
    const realm = seen.get(base) > 1 ? realmOf(model) : ''
    const stamp = priceStamp(model)
    const parts = [base, realm, stamp].filter((part) => part !== '')
    names.set(String(model.id ?? ''), parts.join(' · '))
  }
  return names
}

/**
 * Picker order: free models first, then DeepSeek V4.1 Flash, then the rest in
 * the gateway's own order. Stable for equal ranks.
 * @param {Array} models
 * @returns {Array}
 */
export function orderedModels(models) {
  const list = Array.isArray(models) ? models : []
  const rank = (model) => {
    if (pricingOf(model).free) return 0
    return /deepseek-v4\.1-flash/i.test(String(model?.id ?? '')) ? 1 : 2
  }
  return list
    .map((model, index) => ({ model, index, rank: rank(model) }))
    .sort((a, b) => a.rank - b.rank || a.index - b.index)
    .map((entry) => entry.model)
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
 * @param {{credits?: string, promo?: object, contextWindow?: number, images?: boolean, reasoning?: string[]}} model - gateway entry.
 * @returns {string}
 */
export function modelSubtitle(model, options = {}) {
  const parts = []
  const price = pricingOf(model)
  const observed = Number.isFinite(options.observed) ? options.observed : null
  if (price.free) {
    if (price.promo) {
      // The console answers in the account's own language; keep the panel
      // Chinese unless the promo label really is Chinese.
      const label = /[\u4e00-\u9fff]/.test(price.label) ? price.label : '限时免费'
      const note = /[\u4e00-\u9fff]/.test(price.note) ? price.note.replace(/[。.]$/, '') : ''
      parts.push(note !== '' ? `${label}：${note}` : label)
    } else {
      parts.push('免费')
    }
  } else if (price.ratio !== null && price.ratio > 0) {
    parts.push(`标价 ${price.ratio} 倍积分`)
    // What this account was really billed per 1k tokens, from the console's
    // own usage table: the list price is often not what is charged.
    if (observed === 0) parts.push('你这边实测 0 积分')
    else if (observed !== null) parts.push(`实测 ${Number(observed.toFixed(3))} 积分/千字`)
  } else {
    parts.push('网关没标倍率')
  }
  const context = contextText(model.contextWindow)
  if (context !== '') parts.push(context)
  if (model.images === true) parts.push('支持看图')
  if (Array.isArray(model.reasoning) && model.reasoning.length > 0) {
    parts.push(`思考 ${model.reasoning.map((level) => EFFORT[level] ?? level).join('/')}`)
  }
  return parts.join(' · ') || '网关没标注参数'
}
