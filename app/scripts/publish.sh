#!/usr/bin/env bash
# 把本地跑出来的结果发布到线上（gh-pages 分支）。
# 只动 gh-pages，不动 main：main 放代码，发布产物单独一条分支。
# 仓库地址与站点地址都从 git remote 推导，不再写死个人 Pages 域名。
set -euo pipefail
cd "$(dirname "$0")/.."

ORIGIN="$(git -C .. remote get-url origin)"
REPO="${PAGES_REPO:-$(printf '%s' "$ORIGIN" | sed -e 's#^git@github.com:##' -e 's#^ssh://git@github.com/##' -e 's#^https://github.com/##' -e 's#/*\.git$##')}"
OWNER="${REPO%%/*}"
NAME="${REPO#*/}"
PAGES_URL="${PAGES_URL:-https://$(printf '%s' "$OWNER" | tr '[:upper:]' '[:lower:]').github.io/${NAME}}"

echo "[1/2] 导出静态数据"
node --disable-warning=ExperimentalWarning src/cli.ts export

echo "[2/2] 发布到 gh-pages（仓库：$REPO）"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
cp -R public/. "$TMP/"
touch "$TMP/.nojekyll"
git -C "$TMP" init -q
git -C "$TMP" checkout -q -b gh-pages
git -C "$TMP" add -A
git -C "$TMP" -c user.name="$(git -C .. config user.name 2>/dev/null || echo game-radar)" \
             -c user.email="$(git -C .. config user.email 2>/dev/null || echo bot@localhost)" \
             commit -qm "站点 $(date '+%Y-%m-%d %H:%M')"

TOKEN="$(gh auth token 2>/dev/null || true)"
if [ -n "$TOKEN" ]; then
  PUSH_URL="https://x-access-token:${TOKEN}@github.com/${REPO}.git"
else
  PUSH_URL="$ORIGIN"
fi
git -C "$TMP" push -q --force "$PUSH_URL" gh-pages

echo
echo "已发布：${PAGES_URL}/"
