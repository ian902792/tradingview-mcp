#!/bin/bash
# 雙擊啟動重播練習：面板放進 TradingView 的「STL 重播練習」分頁，程式在背景跑，終端機可以關掉。
# 放不進去時改開原本的小視窗（那個要留著終端機視窗）。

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
[ -n "$node" ] || fail "找不到 node，重播練習沒有啟動。請先安裝 Node.js（18 以上）。"

export TV_CDP_PORT=9223

connected() { curl -s -m 2 "http://127.0.0.1:9223/json/version" >/dev/null 2>&1; }

if ! connected && pgrep -f '/TradingView\.app/Contents/MacOS/TradingView( |$)' >/dev/null; then
  echo "TradingView 開著，但沒有用偵錯埠 9223 啟動，所以連不到。"
  echo "可以幫你重開 TradingView。注意：會關掉目前的視窗，沒存的圖表改動會不見，IBKR 可能要重新登入。"
  echo "按 Enter 重開；不想重開就直接關掉這個視窗。"
  if read -r answer && [ -z "$answer" ]; then
    "$repo/scripts/launch_tv_debug_mac.sh" 9223 || fail "TradingView 沒有重開成功，原因在上面。"
    echo "請在 TradingView 打開「STL 重播練習」分頁，然後按 Enter。"
    read -r _ || exit 1
  else
    fail "沒有重開 TradingView。"
  fi
fi

while true; do
  "$node" "$repo/src/cli/index.js" replay panel --embed --background
  code=$?
  [ "$code" -eq 0 ] && { echo "面板在 TradingView 的「STL 重播練習」分頁裡。這個終端機視窗可以關掉了。"; exit 0; }
  [ "$code" -eq 3 ] || break
  echo "打開「STL 重播練習」分頁（只留一個）後按 Enter 再試；不想試就關掉這個視窗。"
  read -r _ || exit 1
done

echo "面板放不進 TradingView，改開小視窗（這個終端機視窗要留著）。"
"$node" "$repo/src/cli/index.js" replay panel --open || fail "重播練習視窗沒有啟動，原因在上面。"
