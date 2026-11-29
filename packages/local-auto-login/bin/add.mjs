#!/usr/bin/env node
// 给「自动登录」插件保存一个站点的账号密码。
//
//   node ~/.dsh/dsh-go/plugins/local-auto-login/bin/add.mjs
//   node ~/.dsh/dsh-go/plugins/local-auto-login/bin/add.mjs https://github.com/login me@example.com
//
// 密码只写本机 ~/.dsh/dsh-go/auto-login/credentials.json（权限 600），
// 不经过对话、不经过插件视图、不进日志。
import readline from 'node:readline'
import { hostOf, normalizeUrl, setSecret, upsertSite } from '../lib/store.js'

const ask = (question, hidden = false) =>
  new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true })
    if (hidden) {
      rl._writeToOutput = (text) => {
        if (text.trim() === question.trim()) rl.output.write(text)
      }
    }
    rl.question(question, (answer) => {
      rl.close()
      if (hidden) process.stdout.write('\n')
      resolve(answer.trim())
    })
  })

const main = async () => {
  let url = (process.argv[2] ?? '').trim()
  let username = (process.argv[3] ?? '').trim()
  if (url === '') url = await ask('登录页网址（如 https://github.com/login，可只填域名）：')
  if (username === '') username = await ask('账号（邮箱或用户名）：')
  url = normalizeUrl(url)
  const host = hostOf(url)
  if (host === '') {
    console.error('网址不对，需要以 http:// 或 https:// 开头')
    process.exit(1)
  }
  const password = await ask('密码（输入时不显示）：', true)
  if (password === '') {
    console.error('密码不能为空')
    process.exit(1)
  }
  setSecret(host, username, password)
  upsertSite({ host, url, username })
  console.log(`已保存：${host} · ${username}`)
  console.log('回到 App →「全部功能 → 自动登录」，选中这个站点，点「登录」即可。')
}

main().catch((error) => {
  console.error(String(error?.message ?? error))
  process.exit(1)
})
