#!/usr/bin/env node
// Point the WorkBuddy provider at another address.
//
//   node ~/.dsh/dsh-go/plugins/local-dsh-kit/bin/set-url.mjs http://127.0.0.1:7863/v1
//
// Needs the /v1 tail. Handy when the console app runs in another Android
// compatibility container and loopback does not reach it. Restart the engine
// afterwards.
import { setWorkbuddyBaseURL, pingGateway, summary } from '../lib/vault/account.js'

const main = async () => {
  const url = (process.argv[2] ?? '').trim()
  if (url === '') {
    console.log('用法：node set-url.mjs http://主机:端口/v1')
    const view = summary()
    const provider = view.providers.find((item) => item.id === 'workbuddy')
    console.log(provider === undefined ? '这台还没有配置 WorkBuddy。' : `现在是：${provider.baseURL}`)
    process.exit(1)
  }
  if (!/^https?:\/\/[^/\s]+(:\d+)?(\/.*)?$/.test(url)) {
    console.log('地址看起来不对，要写成 http://主机:端口/v1')
    process.exit(1)
  }
  const clean = url.replace(/\/+$/, '')
  const saved = setWorkbuddyBaseURL(clean)
  console.log(`WorkBuddy 地址已改成 ${saved}（旧配置留了 .bak）`)
  const ping = await pingGateway()
  if (ping.ok) console.log(`探测通过：${ping.models ?? '?'} 个模型`)
  else console.log(`暂时探测不通（${ping.reason}）。确认那台机器上的 WorkBuddy 控制台已启动。`)
  console.log('去 App 的「引擎」页重启一次生效。')
}

main().catch((error) => {
  console.log(`失败：${error?.message ?? error}`)
  process.exit(1)
})
