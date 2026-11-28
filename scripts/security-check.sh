#!/usr/bin/env bash
# 开源前安全检查：扫 git 全历史 + 当前工作区的敏感信息，并核对开源必备文件。
# 输出一律脱敏，不把密钥明文打到屏幕上。
# 用法：bash scripts/security-check.sh [仓库根目录]
set -u
ROOT="${1:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
cd "$ROOT" || exit 1

WARN=0
G='\033[32m'; R='\033[31m'; Y='\033[33m'; N='\033[0m'
ok()   { printf "${G}OK${N}  %s\n" "$*"; }
bad()  { printf "${R}警告${N} %s\n" "$*"; WARN=$((WARN+1)); }
info() { printf "${Y}提示${N} %s\n" "$*"; }
sec()  { printf '\n== %s ==\n' "$*"; }

# 把敏感值打码后再显示
mask() {
  sed -E \
    -e 's/(gh[pousr]_[A-Za-z0-9]{6})[A-Za-z0-9]+/\1***/g' \
    -e 's/(sk-[A-Za-z0-9]{6})[A-Za-z0-9]+/\1***/g' \
    -e 's/(AKIA[A-Z0-9]{4})[A-Z0-9]+/\1***/g' \
    -e 's/((password|secret|token)[[:space:]]*[:=][[:space:]]*)[^[:space:]]{6,}/\1***/Ig' \
  | head -10
}

# 只匹配真实密钥前缀：ghp_/gho_/ghs_/ghp 等后接长串，或 sk- 后接长串；
# 不匹配 "token =" 这类代码变量名，避免误报（yaml 库里全是 srcToken 之类）。
PATTERN='gh[pousr]_[A-Za-z0-9]{20,}|sk-[A-Za-z0-9]{20,}|AKIA[A-Z0-9]{16}|AIza[A-Za-z0-9]{20,}|xox[baprs]-[A-Za-z0-9]{10,}'

sec '1. git 全历史（含已删除文件）'
HITS=$(git log -p --all 2>/dev/null | grep -Eio "$PATTERN" | sort -u)
if [ -n "$HITS" ]; then
  bad "git 历史里发现疑似敏感串（已脱敏）："
  printf '%s\n' "$HITS" | mask
else
  ok 'git 全历史未发现密钥/口令前缀'
fi

sec '2. 当前工作区文件'
FILE_HITS=$(grep -rIlE 'gh[pousr]_[A-Za-z0-9]{20,}|sk-[A-Za-z0-9]{20,}|AKIA[A-Z0-9]{16}' \
  --exclude-dir=.git --exclude-dir=node_modules --exclude='*.png' --exclude='*.jpg' . 2>/dev/null || true)
if [ -n "$FILE_HITS" ]; then
  bad "这些文件里有疑似密钥（已脱敏）："
  for f in $FILE_HITS; do
    printf '   %s\n' "$f"
    grep -Eio 'gh[pousr]_[A-Za-z0-9]{20,}|sk-[A-Za-z0-9]{20,}|AKIA[A-Z0-9]{16}' "$f" | head -3 | mask | sed 's/^/     /'
  done
else
  ok '工作区文件未发现密钥前缀'
fi

sec '3. 提交者邮箱'
EMAILS=$(git log --all --format='%ae' 2>/dev/null | sort -u)
printf '%s\n' "$EMAILS" | sed 's/^/   /'
if printf '%s\n' "$EMAILS" | grep -qv 'noreply.github.com'; then
  info '含非 noreply 邮箱；介意的话用 git config user.email 换成 noreply 地址'
else
  ok '全部使用 noreply 邮箱'
fi

sec '4. 开源必备文件'
for f in LICENSE .gitignore; do
  [ -f "$f" ] && ok "$f 存在" || bad "缺 $f"
done
[ -f SECURITY.md ] && ok 'SECURITY.md 存在' || info '建议加 SECURITY.md，写安全问题的私下联系渠道'

sec '5. 内网地址 / 绝对路径 / 测试数据'
PRIV=$(grep -rInE '192\.168\.[0-9]+\.[0-9]+|10\.[0-9]+\.[0-9]+\.[0-9]+|/Users/[A-Za-z]|/home/[A-Za-z]+' \
  --exclude-dir=.git --exclude-dir=node_modules --exclude-dir=vendor . 2>/dev/null | head -8 || true)
if [ -n "$PRIV" ]; then
  info "发现以下内网/绝对路径（确认是否是示例或真实信息）："
  printf '%s\n' "$PRIV" | sed 's/^/   /'
else
  ok '未发现内网 IP 或个人绝对路径'
fi

sec '6. 大文件（>1MB，开源平台有单文件上限）'
BIG=$(find . -path ./.git -prune -o -path ./node_modules -prune -o -type f -size +1M -print 2>/dev/null | head -8)
if [ -n "$BIG" ]; then
  info "以下文件超过 1MB："
  printf '%s\n' "$BIG" | sed 's/^/   /'
else
  ok '无超 1MB 文件'
fi

printf '\n'
if [ "$WARN" -eq 0 ]; then
  printf "${G}检查通过：未发现会被机器人抓取的密钥泄露${N}\n"
else
  printf "${R}发现 ${WARN} 处警告，请逐项确认${N}\n"
fi
