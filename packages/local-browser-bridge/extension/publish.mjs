// 把 release/ 里的安装包发到 GitHub Releases。
// 用法：node extension/publish.mjs [owner/repo]
// 需要已登录的 gh CLI；没有 gh 时会打印手动步骤，不改任何文件。
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.join(HERE, '..')
const RELEASE = path.join(ROOT, 'release')
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'))
const tag = `v${pkg.version}`

function run(args) {
  return execFileSync('gh', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

function hasGh() {
  try {
    execFileSync('gh', ['--version'], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
}

const assets = ['browser-bridge-firefox.xpi', 'browser-bridge-chromium.zip', 'browser-bridge-chromium.crx', 'SHA256SUMS.txt'].map(
  (name) => path.join(RELEASE, name),
)

for (const file of assets) {
  if (!fs.existsSync(file)) {
    console.error(`缺少 ${file}：先运行 node extension/build.mjs`)
    process.exit(1)
  }
}

const repo = process.argv[2] ?? process.env.GITHUB_REPOSITORY ?? ''

if (!hasGh()) {
  console.log('没有 gh CLI。手动发布：')
  console.log(`1. 新建 GitHub Release，tag 用 ${tag}`)
  console.log('2. 上传这些文件：')
  for (const file of assets) console.log(`   ${path.basename(file)}`)
  console.log(`3. 把 release/releases.json 写成 {"url":"https://github.com/<owner>/<repo>/releases/tag/${tag}"}`)
  process.exit(0)
}

const notes = [
  'DSH Go 浏览器桥接扩展。',
  '',
  '- Firefox：下载 .xpi 安装（稳定版需已签名，或使用 Firefox Nightly / Beta 并关闭签名检查）。',
  '- Chromium 系：下载 .zip 解压后「加载已解压的扩展程序」，或安装 .crx。',
  '- 安装后在扩展弹窗里填本机桥接地址（默认 http://127.0.0.1:8790）和 DSH 面板里的一次性配对码。',
].join('\n')

const args = ['release', 'create', tag, ...assets, '--title', `浏览器桥接 ${tag}`, '--notes', notes]
if (repo !== '') args.push('--repo', repo)
try {
  const output = run(args)
  console.log(output)
} catch (error) {
  const message = String(error.stderr ?? error.message ?? error)
  if (message.includes('already exists')) {
    run(['release', 'upload', tag, ...assets, '--clobber', ...(repo === '' ? [] : ['--repo', repo])])
  } else {
    console.error(message)
    process.exit(1)
  }
}

const repoUrl = repo === '' ? run(['repo', 'view', '--json', 'url', '-q', '.url']) : `https://github.com/${repo}`
const url = `${repoUrl.replace(/\.git$/, '')}/releases/tag/${tag}`
fs.writeFileSync(path.join(RELEASE, 'releases.json'), `${JSON.stringify({ url }, null, 2)}\n`)
console.log(`已发布：${url}`)
