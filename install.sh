#!/usr/bin/env bash
# 一键安装 workbuddy 网关插件 + 聚合网关插件，并把 DSH 的 WorkBuddy provider
# 指向聚合网关（127.0.0.1:7874），让模型调用自动享受多账号无感轮换。
#
# 在 DSH 的终端里执行：
#   bash <(curl -fsSL https://raw.githubusercontent.com/1234757846/dsh-go-plugins/main/install.sh)
# 或者 clone 后：
#   cd ~/dsh-go-plugins && bash install.sh
#
# 装完去 App 「设置 → 引擎 → 重启引擎」一次即可生效。
set -eu

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DSH_HOME="${DSH_HOME:-$HOME/.dsh}"
PLUGINS="$DSH_HOME/dsh-go/plugins"
PATCH="$DSH_HOME/profiles/web/cordis.patch.yml"
BASE="http://127.0.0.1:7874/v1"

say() { printf '==> %s\n' "$*"; }

# 1. 检查 DSH 环境
if [ ! -d "$DSH_HOME/profiles/web" ]; then
  say "找不到 $DSH_HOME/profiles/web，请确认在 DSH 的终端里运行"
  exit 1
fi
mkdir -p "$PLUGINS"

# 2. 安装两个插件（workbuddy 网关本体 + 聚合网关）
for name in local-workbuddy local-aggregate; do
  src="$REPO_DIR/packages/$name"
  if [ ! -d "$src" ]; then
    say "跳过 $name（源码目录不存在）"
    continue
  fi
  say "安装 $name"
  rm -rf "$PLUGINS/$name"
  cp -r "$src" "$PLUGINS/$name"
  dsh plugin --profile web add "$PLUGINS/$name" >/dev/null 2>&1 || true
done

# 3. 把 WorkBuddy provider 的 baseURL 改成聚合网关（用 node + vendor/yaml，保留注释和其他配置）
say "把 WorkBuddy provider 指向聚合网关 $BASE"
node - "$PATCH" "$BASE" "$REPO_DIR" <<'NODE'
const fs = require('node:fs')
const { createRequire } = require('node:module')
const [file, base, repoDir] = process.argv.slice(2)
if (!fs.existsSync(file)) { console.log('  跳过：找不到 patch 文件'); process.exit(0) }
const req = createRequire(repoDir + '/install.sh')
let YAML
try { YAML = req(repoDir + '/vendor/yaml') } catch {}
if (!YAML) { console.log('  跳过：找不到 yaml 解析库'); process.exit(0) }
const doc = YAML.parseDocument(fs.readFileSync(file, 'utf8'))
let i = doc.contents.items.findIndex((it) => it.get('id') === 'llm-pi-ai')
if (i < 0) { console.log('  跳过：找不到 llm-pi-ai 配置'); process.exit(0) }
const cur = doc.getIn([i, 'config', 'providers', 'workbuddy', 'baseURL'])
if (cur === base) { console.log('  已经指向聚合网关'); process.exit(0) }
doc.setIn([i, 'config', 'providers', 'workbuddy', 'baseURL'], base)
fs.copyFileSync(file, file + '.bak-before-aggregate')
fs.writeFileSync(file, doc.toString({ lineWidth: 0 }), 'utf8')
console.log('  已改：' + cur + ' -> ' + base)
NODE

say "完成。现在去 App 「设置 → 引擎 → 重启引擎」一次。"
say "重启后 DSH 的 WorkBuddy 模型会走聚合网关 $BASE，自动多账号无感换号。"
