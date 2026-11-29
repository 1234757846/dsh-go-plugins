// WorkBuddy 账号登录（设备授权流程）与本地凭证存储。
//
// 与手机上 WorkBuddy 控制台无关：插件自己发起 OAuth 设备授权，拿到 accessToken /
// refreshToken 后存在 ~/.dsh/dsh-go/workbuddy-auth/，聊天、模型、签到、额度全部直连
// copilot.tencent.com / codebuddy.cn，不再经过控制台 App。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const HOME = process.env.DSH_HOME?.trim() || path.join(os.homedir(), '.dsh')
const AUTH_DIR = path.join(HOME, 'dsh-go', 'workbuddy-auth')
const UA = 'CLI/2.63.2 CodeBuddy/2.63.2'

export const REALMS = {
  cn: {
    label: '中国',
    base: 'https://copilot.tencent.com',
    billing: 'https://www.codebuddy.cn',
    origin: 'https://www.codebuddy.cn',
  },
  global: {
    label: '国际',
    base: 'https://www.workbuddy.ai',
    billing: 'https://www.workbuddy.ai',
    origin: 'https://www.workbuddy.ai',
  },
}

export function realmOf(account) {
  return account?.realm === 'global' ? REALMS.global : REALMS.cn
}

function headers(origin, extra = {}) {
  return {
    'content-type': 'application/json',
    accept: 'application/json, text/plain, */*',
    'x-requested-with': 'XMLHttpRequest',
    origin,
    referer: `${origin}/`,
    'user-agent': UA,
    ...extra,
  }
}

async function envelope(url, init) {
  const response = await fetch(url, init)
  const text = await response.text()
  let body
  try {
    body = JSON.parse(text)
  } catch {
    throw new Error(`上游返回 ${response.status}`)
  }
  if (response.status >= 400) throw new Error(`上游 ${response.status}`)
  if (body?.code !== 0) throw new Error(body?.msg || `上游 code ${body?.code}`)
  return body.data
}

/** 发起设备授权：返回 state 和给用户打开的授权地址。 */
export async function loginStart(realm = 'cn') {
  const r = realm === 'global' ? REALMS.global : REALMS.cn
  const data = await envelope(`${r.base}/v2/plugin/auth/state?platform=CLI`, {
    method: 'POST',
    headers: headers(r.origin),
    body: '{}',
  })
  if (!data?.state || !data?.authUrl) throw new Error('登录接口没有返回授权地址')
  return { state: data.state, authUrl: data.authUrl, realm: realm === 'global' ? 'global' : 'cn' }
}

/** 轮询一次授权结果；未完成返回 { done: false }。 */
export async function loginPoll(state, realm = 'cn') {
  const r = realm === 'global' ? REALMS.global : REALMS.cn
  let token
  try {
    token = await envelope(`${r.base}/v2/plugin/auth/token?state=${encodeURIComponent(state)}`, {
      method: 'GET',
      headers: headers(r.origin),
    })
  } catch {
    return { done: false }
  }
  if (!token?.accessToken) return { done: false }
  let account = {}
  try {
    account = await envelope(`${r.base}/v2/plugin/login/account?state=${encodeURIComponent(state)}`, {
      method: 'GET',
      headers: headers(r.origin, { authorization: `Bearer ${token.accessToken}` }),
    })
  } catch {}
  if (!account?.uid) return { done: false }
  const record = {
    accessToken: token.accessToken,
    refreshToken: token.refreshToken ?? '',
    expiresAt: Date.now() + (Number(token.expiresIn) || 0) * 1000,
    domain: token.domain ?? '',
    uid: String(account.uid),
    nickname: account.nickname ?? '',
    enterpriseId: account.enterpriseId ?? '',
    realm: realm === 'global' ? 'global' : 'cn',
  }
  saveAccount(record)
  return { done: true, account: record }
}

/** 用 refreshToken 换新 accessToken。 */
export async function refreshAccount(account) {
  const r = realmOf(account)
  if (!account.refreshToken) throw new Error('没有 refreshToken')
  const data = await envelope(`${r.base}/v2/plugin/auth/token/refresh`, {
    method: 'POST',
    headers: headers(r.origin, {
      'x-refresh-token': account.refreshToken,
      'x-auth-refresh-source': 'plugin',
      ...(account.enterpriseId ? { 'x-enterprise-id': account.enterpriseId } : {}),
    }),
  })
  if (!data?.accessToken) throw new Error('刷新没有返回新令牌')
  const next = {
    ...account,
    accessToken: data.accessToken,
    refreshToken: data.refreshToken ?? account.refreshToken,
    expiresAt: Date.now() + (Number(data.expiresIn) || 0) * 1000,
    domain: data.domain ?? account.domain,
  }
  saveAccount(next)
  return next
}

/** 快过期就先刷新；刷新失败沿用旧令牌。 */
export async function ensureFresh(account, withinMs = 10 * 60_000) {
  if (!account.expiresAt || account.expiresAt - Date.now() > withinMs) return account
  try {
    return await refreshAccount(account)
  } catch {
    return account
  }
}

export function listAccounts() {
  try {
    return fs
      .readdirSync(AUTH_DIR)
      .filter((file) => file.startsWith('workbuddy-') && file.endsWith('.json'))
      .map((file) => {
        try {
          const record = JSON.parse(fs.readFileSync(path.join(AUTH_DIR, file), 'utf8'))
          return record?.uid && record?.accessToken ? record : undefined
        } catch {
          return undefined
        }
      })
      .filter(Boolean)
  } catch {
    return []
  }
}

export function saveAccount(record) {
  fs.mkdirSync(AUTH_DIR, { recursive: true })
  fs.writeFileSync(path.join(AUTH_DIR, `workbuddy-${record.uid}.json`), `${JSON.stringify(record, null, 2)}\n`, 'utf8')
}

export function removeAccount(uid) {
  try {
    fs.unlinkSync(path.join(AUTH_DIR, `workbuddy-${uid}.json`))
    return true
  } catch {
    return false
  }
}
