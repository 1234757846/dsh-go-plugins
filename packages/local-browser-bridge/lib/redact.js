// 脱敏：正文回传与诊断日志都先过这里。宁可多遮一点，也不把令牌/口令带出去。
const SECRET_KEYS =
  /((?:authorization|bearer|token|secret|password|passwd|pwd|api[_-]?key|access[_-]?key|session[_-]?id|sessionid|cookie|set-cookie|pairing[_-]?code)\s*[:=]\s*)("[^"]{0,400}"|'[^']{0,400}'|[^\s&;,，。]{1,400})/gi

const PATTERNS = [
  // JWT
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, '[已脱敏·JWT]'],
  // 长十六进制串（token / 哈希 / 私钥片段）
  [/\b[A-Fa-f0-9]{32,}\b/g, '[已脱敏·长串]'],
  // 长 base64（可能是密钥或 cookie 真值）
  [/\b[A-Za-z0-9+/]{40,}={0,2}\b/g, '[已脱敏·长串]'],
  // Bearer / Basic 认证头
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, '$1 [已脱敏]'],
  // 中国大陆身份证号
  [/\b\d{17}[\dXx]\b/g, '[已脱敏·证件号]'],
  // 银行卡号：保留后四位
  [/\b(?:\d[ -]?){15,18}\d\b/g, (match) => {
    const digits = match.replace(/\D/g, '')
    return `${'*'.repeat(Math.max(0, digits.length - 4))}${digits.slice(-4)}`
  }],
]

/**
 * 遮掉疑似凭据。level=log 时连邮箱、手机号一起遮，用于诊断日志。
 * @param {unknown} input
 * @param {{ level?: 'text' | 'log' }} [options]
 * @returns {string}
 */
export function redact(input, options = {}) {
  let text = typeof input === 'string' ? input : input === undefined ? '' : String(input)
  if (text === '') return text
  // 先处理 Bearer / Basic，否则 "Authorization: Bearer xxx" 只会遮掉 Bearer 这个词。
  text = text.replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, '$1 [已脱敏]')
  text = text.replace(SECRET_KEYS, (_match, head, value) => `${head}${maskValue(value)}`)
  for (const [pattern, replacement] of PATTERNS) text = text.replace(pattern, replacement)
  if (options.level === 'log') {
    text = text.replace(/[\w.+-]+@[\w-]+\.[\w.-]{2,}/g, '[已脱敏·邮箱]')
    text = text.replace(/\b(?:\+?86[ -]?)?1[3-9]\d{9}\b/g, '[已脱敏·手机号]')
  }
  return text
}

function maskValue(value) {
  const quoted = /^["']/.test(value)
  if (quoted) return value[0] + '[已脱敏]' + value[0]
  return '[已脱敏]'
}

/** 日志行：带上时间与级别，正文脱敏后再交给面板。 */
export function logLine(level, message) {
  const stamp = new Date().toISOString().slice(11, 19)
  return `${stamp} ${level} ${redact(message, { level: 'log' })}`.slice(0, 300)
}
