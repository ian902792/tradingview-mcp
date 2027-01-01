#!/bin/bash
# 雙擊啟動重播練習小視窗。關掉終端機視窗就停止。

# 捷徑（symlink）也能用：先找到這個檔案真正的位置。
self="$0"
while [ -L "$self" ]; do
  target="$(readlink "$self")"
  case "$target" in /*) self="$target" ;; *) self="$(dirname "$self")/$target" ;; esac
done
repo="$(cd "$(dirname "$self")/.." && pwd)"

# Finder 啟動時 PATH 常常沒有 node。
node="$(command -v node || true)"
for candidate in \
  "$HOME/.local/share/fnm/aliases/default/bin/node" \
  "$HOME/.fnm/aliases/default/bin/node" \
  "$HOME/.volta/bin/node" \
  /opt/homebrew/bin/node \
  /usr/local/bin/node; do
  [ -n "$node" ] && break
  [ -x "$candidate" ] && node="$candidate"
done

fail() {
  echo "$1"
  echo "按 Enter 關閉。"
  read -r _
  exit 1
}
[ -n "$node" ] || fail "找不到 node，重播練習視窗沒有啟動。請先安裝 Node.js（18 以上）。"

export TV_CDP_PORT=9223
"$node" "$repo/src/cli/index.js" replay panel --open || fail "重播練習視窗沒有啟動，原因在上面。"
