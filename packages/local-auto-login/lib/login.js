// 通用网页表单登录：GET 登录页 → 解析含密码框的表单 → 带 CSRF 隐藏字段提交
// → 手动跟随重定向并保存 cookie。适合 GitHub 这类服务端渲染的登录页；
// 需要 JS 渲染、滑块验证码或短信验证的站点会明确报错，不会假装成功。
import { hostOf, loadCookies, saveCookies } from './store.js'

const UA = 'Mozilla/5.0 (Linux; Android 14; WDY-AN00) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Mobile Safari/537.36'

function cookieHeader(jar) {
  return [...jar.entries()].map(([name, value]) => `${name}=${value}`).join('; ')
}

function absorbCookies(response, jar) {
  const list = typeof response.headers.getSetCookie === 'function'
    ? response.headers.getSetCookie()
    : String(response.headers.get('set-cookie') ?? '').split(/,(?=[^;]+=)/)
  for (const line of list) {
    const pair = String(line).split(';')[0]
    const eq = pair.indexOf('=')
    if (eq > 0) jar.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim())
  }
}

function decodeEntities(text) {
  return String(text ?? '')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
}

/** 找出含密码框的表单，返回 action / method / 字段列表。 */
export function parseLoginForm(html, pageUrl) {
  const forms = String(html ?? '').match(/<form\b[\s\S]*?<\/form>/gi) ?? []
  for (const form of forms) {
    if (!/type\s*=\s*["']?password/i.test(form)) continue
    const action = decodeEntities((form.match(/action\s*=\s*["']([^"']+)["']/i) ?? [])[1] ?? '')
    const method = String((form.match(/method\s*=\s*["']([^"']+)["']/i) ?? [])[1] ?? 'post').toUpperCase()
    const fields = []
    for (const input of form.match(/<input\b[^>]*>/gi) ?? []) {
      const name = decodeEntities((input.match(/name\s*=\s*["']([^"']+)["']/i) ?? [])[1] ?? '')
      if (name === '') continue
      const type = String((input.match(/type\s*=\s*["']([^"']+)["']/i) ?? [])[1] ?? 'text').toLowerCase()
      const value = decodeEntities((input.match(/value\s*=\s*["']([^"']*)["']/i) ?? [])[1] ?? '')
      fields.push({ name, type, value })
    }
    let target
    try {
      target = new URL(action === '' ? pageUrl : action, pageUrl).toString()
    } catch {
      target = pageUrl
    }
    return { action: target, method, fields }
  }
  return undefined
}

async function fetchManual(url, init, jar, maxHops = 6) {
  let current = url
  let response
  for (let hop = 0; hop <= maxHops; hop += 1) {
    response = await fetch(current, {
      ...init,
      redirect: 'manual',
      headers: {
        ...(init?.headers ?? {}),
        ...(jar.size > 0 ? { cookie: cookieHeader(jar) } : {}),
      },
      signal: AbortSignal.timeout(25_000),
    })
    absorbCookies(response, jar)
    if (![301, 302, 303, 307, 308].includes(response.status)) return { response, finalUrl: current }
    const location = response.headers.get('location')
    if (!location) return { response, finalUrl: current }
    current = new URL(location, current).toString()
    init = { ...init, method: response.status === 303 ? 'GET' : init?.method, body: response.status === 303 ? undefined : init?.body }
  }
  return { response, finalUrl: current }
}

function looksLoggedIn(html, finalUrl, loginUrl) {
  const text = String(html ?? '')
  const url = String(finalUrl ?? '')
  if (/type\s*=\s*["']?password/i.test(text)) return false
  if (/two-factor|two_factor|verify|challenge|验证码|captcha/i.test(url)) return false
  if (/\/login|\/signin|\/session/i.test(url) && url !== loginUrl) return false
  return true
}

/**
 * 登录一个站点。
 * @returns {Promise<{ ok: boolean, message: string, finalUrl?: string }>}
 */
export async function loginSite({ url, username, password }) {
  const host = hostOf(url)
  if (host === '') return { ok: false, message: '网址不对' }
  const jar = loadCookies(host)
  // 先试给到的地址；没有密码表单时再试常见登录路径（HTTPS 站点常把登录放 /login）。
  const candidates = [url]
  try {
    const origin = new URL(url).origin
    for (const path of ['/login', '/signin', '/session', '/auth/login']) {
      const candidate = new URL(path, origin).toString()
      if (!candidates.includes(candidate)) candidates.push(candidate)
    }
  } catch {}
  let loginUrl = url
  let form
  let lastError = ''
  for (const candidate of candidates) {
    try {
      const { response: page, finalUrl } = await fetchManual(candidate, {
        headers: { 'user-agent': UA, accept: 'text/html' },
      }, jar)
      const html = await page.text()
      const found = parseLoginForm(html, finalUrl)
      if (found !== undefined) {
        form = found
        loginUrl = finalUrl
        break
      }
    } catch (error) {
      lastError = String(error?.message ?? error)
    }
  }
  if (form === undefined) {
    return { ok: false, message: lastError !== '' ? `打不开登录页：${lastError.slice(0, 40)}` : '这个页面里没找到密码表单：可能需要 JS 渲染，或地址不是登录页' }
  }
  const userField = form.fields.find((field) => field.type === 'email')
    ?? form.fields.find((field) => /user|login|email|account|phone/i.test(field.name))
  const passField = form.fields.find((field) => field.type === 'password')
  if (userField === undefined || passField === undefined) {
    return { ok: false, message: '表单里没认出账号框或密码框' }
  }
  const body = new URLSearchParams()
  for (const field of form.fields) {
    if (field.type === 'submit' || field.type === 'button') continue
    if (field === userField) body.set(field.name, username)
    else if (field === passField) body.set(field.name, password)
    else body.set(field.name, field.value)
  }
  const { response, finalUrl } = await fetchManual(form.action, {
    method: form.method,
    headers: {
      'user-agent': UA,
      'content-type': 'application/x-www-form-urlencoded',
      accept: 'text/html',
      referer: loginUrl,
      ...(jar.size > 0 ? { cookie: cookieHeader(jar) } : {}),
    },
    body: body.toString(),
  }, jar)
  const landed = await response.text().catch(() => '')
  saveCookies(host, jar)
  if (!looksLoggedIn(landed, finalUrl, loginUrl)) {
    if (/two-factor|two_factor|验证码|captcha|challenge/i.test(finalUrl)) {
      return { ok: false, message: '账号密码通过了，但站点要求二次验证（2FA / 验证码），需要在浏览器里完成', finalUrl }
    }
    return { ok: false, message: '提交后仍在登录页：账号或密码不对，或站点要验证码', finalUrl }
  }
  return { ok: true, message: `登录成功：${host}`, finalUrl }
}

/** 带着保存的 cookie 抓一个页面。 */
export async function fetchWithCookies(url) {
  const host = hostOf(url)
  const jar = loadCookies(host)
  const { response, finalUrl } = await fetchManual(url, {
    headers: { 'user-agent': UA, accept: 'text/html' },
  }, jar)
  saveCookies(host, jar)
  const html = await response.text()
  const title = (html.match(/<title[^>]*>([\s\S]*?)<\/title>/i) ?? [])[1] ?? ''
  return {
    ok: response.ok,
    status: response.status,
    finalUrl,
    title: decodeEntities(title).replace(/\s+/g, ' ').trim().slice(0, 80),
    length: html.length,
    loggedIn: looksLoggedIn(html, finalUrl, finalUrl),
  }
}
