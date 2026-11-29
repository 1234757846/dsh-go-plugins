#!/usr/bin/env node
// Pull the model / account / plugin bundle from the disk onto this device.
//
//   node ~/.dsh/dsh-go/plugins/local-dsh-kit/bin/restore.mjs
//
// First run bin/login.mjs once so the disk credentials exist. Existing settings
// are kept: keys are merged, provider entries are replaced by the uploaded copy,
// plugin folders are written, and the old files stay next to them as .bak-<ts>.
import { readConfig, remoteKeyHint } from '../lib/vault/sync.js'
import { restore } from '../lib/vault/account.js'

const main = async () => {
  const config = readConfig()
  if (config === undefined) {
    console.log('还没登录网盘。先跑：node ' + new URL('./login.mjs', import.meta.url).pathname)
    process.exit(1)
  }
  console.log(`从 ${remoteKeyHint(config)} 恢复模型 / 账号 / 插件…`)
  const done = await restore(config)
  console.log(`写入 ${done.written.length} 个文件`)
  for (const file of done.written) console.log(`  ${file}`)
  if (done.plugins.length > 0) console.log(`插件目录：${done.plugins.join('、')}`)
  if (done.baseURL !== '') console.log(`WorkBuddy API 网址：${done.baseURL}`)
  if (done.skipped > 0) console.log(`跳过 ${done.skipped} 个已一致的配置`)
  if (done.script !== undefined) {
    console.log('\n还差一步：把插件装进 profile，再重启引擎。跑：')
    console.log(`  sh "${done.script}"`)
  }
  console.log('\n完成后去 App 的「引擎」页重启一次。')
}

main().catch((error) => {
  console.log(`恢复失败：${error?.message ?? error}`)
  process.exit(1)
})
