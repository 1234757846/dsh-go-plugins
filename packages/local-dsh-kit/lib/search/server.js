// 插件内置的搜索 / 抓取服务。
//
// 引擎里的 web-deepseek-api 只认两个接口：
//   POST /v1/tools/search  { query, count, need_content? }  → { results: [{url,title,snippet,summary?,date?}] }
//   POST /v1/tools/fetch   { url }                          → { content }
// 这里直接用 Bing（cn.bing.com）和百度网页版抓结果，再把网页正文抽成纯文本；
// 只监听 127.0.0.1:7875，不依赖手机上的 WorkBuddy 控制台。
import http from 'node:http'

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36'
const PORT = 7875
const HOST = '127.0.0.1'
const MAX_CONTENT = 20_000

function json(res, status, value) {
  const body = JSON.stringify(value)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
  })
  res.end(body)
}

function readBody(req, limit = 256 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > limit) { reject(new Error('body too large')); req.destroy(); return }
      chunks.push(chunk)
    })
    req.on('end', () => {
      try {
        resolve(chunks.length === 0 ? {} : JSON.parse(Buffer.concat(chunks).toString('utf8')))
      } catch {
        reject(new Error('invalid json'))
      }
    })
    req.on('error', reject)
  })
}

function decodeEntities(text) {
  return String(text ?? '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&ensp;|&emsp;|&thinsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(Number.parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(Number.parseInt(dec, 10)))
}

function stripTags(html) {
  return decodeEntities(
    String(html ?? '')
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<[^>]+>/g, ' '),
  ).replace(/\s+/g, ' ').trim()
}

/** Bing 网页版：<li class="b_algo"> 里取标题和摘要。 */
async function searchBing(query, count) {
  const url = `https://cn.bing.com/search?q=${encodeURIComponent(query)}&setlang=zh-cn&count=${Math.max(count, 10)}`
  const response = await fetch(url, {
    redirect: 'follow',
    headers: { 'user-agent': UA, 'accept-language': 'zh-CN,zh;q=0.9', accept: 'text/html' },
    signal: AbortSignal.timeout(15_000),
  })
  if (!response.ok) throw new Error(`bing ${response.status}`)
  const html = await response.text()
  const results = []
  for (const block of html.split('<li class="b_algo"').slice(1)) {
    const link = block.match(/<h2[^>]*>\s*<a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i)
    if (link === null) continue
    const title = stripTags(link[2])
    const snippet = stripTags(
      (block.match(/<p[^>]*>([\s\S]*?)<\/p>/i) ?? block.match(/<div class="b_caption"[^>]*>([\s\S]*?)<\/div>/i) ?? [])[1] ?? '',
    )
    results.push({
      url: decodeEntities(link[1]),
      title: title !== '' ? title : link[1],
      snippet,
      summary: snippet,
      date: null,
    })
    if (results.length >= count) break
  }
  return results
}

/** 百度网页版：<div class="result"> 里取标题和摘要。 */
async function searchBaidu(query, count) {
  const url = `https://www.baidu.com/s?wd=${encodeURIComponent(query)}&rn=${Math.max(count, 10)}`
  const response = await fetch(url, {
    redirect: 'follow',
    headers: { 'user-agent': UA, 'accept-language': 'zh-CN,zh;q=0.9', accept: 'text/html' },
    signal: AbortSignal.timeout(15_000),
  })
  if (!response.ok) throw new Error(`baidu ${response.status}`)
  const html = await response.text()
  const results = []
  for (const block of html.split(/<div[^>]+class="[^"]*\bresult\b[^"]*"/).slice(1)) {
    const link = block.match(/<h3[^>]*>[\s\S]*?<a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i)
    if (link === null) continue
    const snippet = stripTags(
      (block.match(/class="[^"]*c-abstract[^"]*"[^>]*>([\s\S]*?)<\/div>/i) ??
        block.match(/class="[^"]*content-right[^"]*"[^>]*>([\s\S]*?)<\/span>/i) ??
        [])[1] ?? '',
    )
    results.push({
      url: decodeEntities(link[1]),
      title: stripTags(link[2]) || link[1],
      snippet,
      summary: snippet,
      date: null,
    })
    if (results.length >= count) break
  }
  return results
}

async function fetchPage(url) {
  const response = await fetch(url, {
    redirect: 'follow',
    headers: { 'user-agent': UA, 'accept-language': 'zh-CN,zh;q=0.9' },
    signal: AbortSignal.timeout(20_000),
  })
  if (!response.ok) throw new Error(`页面返回 ${response.status}`)
  const type = response.headers.get('content-type') ?? ''
  if (/json|text\/plain/i.test(type)) {
    const text = await response.text()
    return text.slice(0, MAX_CONTENT)
  }
  const html = await response.text()
  return stripTags(html).slice(0, MAX_CONTENT)
}

async function handle(req, res) {
  if (req.method === 'GET' && (req.url === '/health' || req.url === '/')) {
    return json(res, 200, { ok: true, service: 'dsh-kit-search' })
  }
  if (req.method !== 'POST') return json(res, 405, { error: { message: 'POST only' } })
  const body = await readBody(req)
  if (req.url === '/v1/tools/search') {
    const query = String(body.query ?? '').trim()
    if (query === '') return json(res, 400, { error: { message: '缺少 query' } })
    const count = Math.min(Math.max(Number.parseInt(String(body.count ?? 8), 10) || 8, 1), 20)
    let results = await searchBing(query, count).catch(() => [])
    if (results.length === 0) results = await searchBaidu(query, count).catch(() => [])
    if (results.length === 0) return json(res, 502, { error: { message: '搜索源没有返回结果' } })
    return json(res, 200, { results })
  }
  if (req.url === '/v1/tools/fetch') {
    const url = String(body.url ?? '').trim()
    if (!/^https?:\/\//i.test(url)) return json(res, 400, { error: { message: '缺少 url' } })
    const content = await fetchPage(url)
    if (content.trim() === '') return json(res, 502, { error: { message: '页面没有正文' } })
    return json(res, 200, { content })
  }
  return json(res, 404, { error: { message: 'not found' } })
}

/** 启动内置搜索服务；返回停止函数。 */
export function startSearch() {
  const server = http.createServer((req, res) => {
    handle(req, res).catch((error) => {
      try {
        json(res, 502, { error: { message: String(error?.message ?? error) } })
      } catch {}
    })
  })
  server.listen(PORT, HOST, () => {
    process.stdout.write(`[local-dsh-kit] search on http://${HOST}:${PORT}\n`)
  })
  server.on('error', (error) => {
    process.stderr.write(`[local-dsh-kit] search listen failed: ${String(error?.message ?? error)}\n`)
  })
  server.unref?.()
  return () => server.close()
}

export const SEARCH_BASE_URL = `http://${HOST}:${PORT}/v1/tools`
