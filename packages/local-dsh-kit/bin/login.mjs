#!/usr/bin/env node
// One-time WebDAV login for DSH 工具箱（对话备份）。
//
//   node ~/.dsh/dsh-go/plugins/local-dsh-kit/bin/login.mjs
//
// Writes ~/.dsh/dsh-go/chat-vault-sync.json (mode 600). The password never goes
// through a chat message, a plugin view or the conversation log.
import fs from 'node:fs'
import path from 'node:path'
import readline from 'node:readline'
import { writeConfig, testConnection, syncBoth, CONFIG_FILE } from '../lib/vault/sync.js'
import { dshHome } from '../lib/vault/vault.js'

const ask = (question, hidden = false) =>
  new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true })
    if (hidden) rl._writeToOutput = (text) => {
      if (text.trim() === question.trim()) rl.output.write(text)
    }
    rl.question(question, (answer) => {
      rl.close()
      if (hidden) process.stdout.write('\n')
      resolve(answer.trim())
    })
  })

const presetHint = () => {
  const file = CONFIG_FILE()
  if (!fs.existsSync(file)) return
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (raw?.url) console.log(`现在是：${raw.url}（账号 ${raw.user ?? ''}）`)
  } catch {}
}

const main = async () => {
  console.log('对话随身带 · 网盘登录')
  console.log('填一遍就好，密码只存在本机（' + path.join(dshHome(), 'dsh-go', 'chat-vault-sync.json') + '）。')
  presetHint()

  const url =
    process.env.VAULT_URL?.trim() ||
    (await ask('网盘 WebDAV 地址（例如 https://dav.jianguoyun.com/dav）：'))
  if (url === '') {
    console.log('没有地址就不登录，退出。')
    process.exit(1)
  }
  const user = process.env.VAULT_USER?.trim() || (await ask('账号（邮箱）：'))
  const password = process.env.VAULT_PASSWORD || (await ask('密码 / 应用密码：', true))
  if (user === '' || password === '') {
    console.log('账号或密码空着，退出。')
    process.exit(1)
  }
  const dir = process.env.VAULT_DIR?.trim() || 'dsh-chat-vault'

  const config = { url, user, password, dir, auto: true }
  process.stdout.write('正在连接网盘… ')
  try {
    await testConnection(config)
  } catch (error) {
    console.log(`\n连不上：${error?.message ?? error}`)
    console.log('核对地址、账号和应用密码；坚果云要在「账户信息 → 安全选项」里生成应用密码。')
    process.exit(1)
  }
  console.log('通了')

  writeConfig(config)
  console.log(`已登录，配置写到 ${CONFIG_FILE()}`)

  process.stdout.write('先和云端对一遍… ')
  try {
    const done = await syncBoth(config)
    const parts = []
    if (done.down.downloaded > 0) parts.push(`取回 ${done.down.downloaded} 条`)
    if (done.up.uploaded > 0) parts.push(`上传 ${done.up.uploaded} 条`)
    console.log(parts.length === 0 ? `两边一致，云端 ${done.up.remote} 条` : parts.join('，'))
  } catch (error) {
    console.log(`\n首次同步失败：${error?.message ?? error}（之后可以在插件面板里重试）`)
  }
  console.log('完成。回到 App 打开「对话随身带」面板就能同步。')
}

main().catch((error) => {
  console.log(`出错：${error?.message ?? error}`)
  process.exit(1)
})
