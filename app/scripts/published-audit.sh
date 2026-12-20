#!/usr/bin/env bash
# 体检「线上已有静态数据」：把数据异常和代码回归分开。
#
# audit.mjs 退出码：0 = 正常（未知不算失败）；1 = 线上数据有异常；2 = 参数/读取/脚本自身错误。
# 这里只把「退出码 1（数据异常）」降级成 warning —— 线上数据是定时任务产出的，不该拖红
# 每一个无关的代码 PR。退出码 2（代码/环境/参数错误）原样失败，真实异常照常红。
#
# 用法（在 app 目录下）：
#   DATA_DIR=<导出目录> bash scripts/published-audit.sh "$DATA_DIR"
# 环境变量：
#   GITHUB_STEP_SUMMARY   有则把报告追加进去
#   PUBLISHED_AUDIT_REPORT 有则把报告另存一份（供 artifact 上传）
set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DIR="${1:?用法: published-audit.sh <数据目录> [audit.mjs 其它参数]}"
shift

REPORT="$(mktemp)"
trap 'rm -f "$REPORT"' EXIT

node --disable-warning=ExperimentalWarning "$SCRIPT_DIR/audit.mjs" --dir="$DIR" "$@" >"$REPORT" 2>&1
rc=$?

cat "$REPORT"
if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then cat "$REPORT" >> "$GITHUB_STEP_SUMMARY"; fi
if [ -n "${PUBLISHED_AUDIT_REPORT:-}" ]; then cp "$REPORT" "$PUBLISHED_AUDIT_REPORT"; fi

case "$rc" in
  0)
    echo "published-audit：线上数据体检正常"
    exit 0
    ;;
  1)
    echo "::warning title=线上数据异常（非代码回归）::体检发现线上已有数据异常，已保留报告；不拖红本次代码 PR。"
    exit 0
    ;;
  *)
    echo "::error title=published-audit 执行错误::audit.mjs 退出码 ${rc}（参数/读取/脚本自身错误），按真实错误退出。"
    exit "$rc"
    ;;
esac
