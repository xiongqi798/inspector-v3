#!/bin/bash
set -u
cd "$(dirname "$0")"
if ! command -v node >/dev/null 2>&1; then
  echo
  echo "没有找到 Node.js，无法运行自动卸载脚本。"
  echo
  read -r -p "按回车退出……" _
  exit 1
fi
node uninstall.mjs
status=$?
echo
read -r -p "按回车关闭窗口……" _
exit "$status"
