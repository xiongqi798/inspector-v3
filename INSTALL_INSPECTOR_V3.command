#!/bin/bash
set -u
cd "$(dirname "$0")"
if ! command -v node >/dev/null 2>&1; then
  echo
  echo "安装失败：没有找到 Node.js。"
  echo "请先安装 Node.js 22.19 或更新的 22.x/24.x LTS，然后再次双击本文件。"
  echo
  read -r -p "按回车退出……" _
  exit 1
fi
node install.mjs
status=$?
echo
if [ "$status" -ne 0 ]; then
  read -r -p "安装未完成。按回车退出……" _
  exit "$status"
fi
read -r -p "安装器已完成。按回车关闭窗口……" _
