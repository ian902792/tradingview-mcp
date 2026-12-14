#!/bin/bash
# Launch TradingView Desktop on macOS with Chrome DevTools Protocol enabled
# Usage: ./scripts/launch_tv_debug_mac.sh [port]

PORT="${1:-9223}"

# Auto-detect TradingView install location
APP=""
LOCATIONS=(
  "/Applications/TradingView.app/Contents/MacOS/TradingView"
  "$HOME/Applications/TradingView.app/Contents/MacOS/TradingView"
)

for loc in "${LOCATIONS[@]}"; do
  if [ -f "$loc" ]; then
    APP="$loc"
    break
  fi
done

# Fallback: search with mdfind (Spotlight)
if [ -z "$APP" ]; then
  APP=$(mdfind "kMDItemCFBundleIdentifier == 'com.niceincontact.TradingView'" 2>/dev/null | head -1)
  if [ -n "$APP" ]; then
    APP="$APP/Contents/MacOS/TradingView"
  fi
fi

# Fallback: find any TradingView.app
if [ -z "$APP" ] || [ ! -f "$APP" ]; then
  APP=$(find /Applications "$HOME/Applications" -name "TradingView.app" -maxdepth 2 2>/dev/null | head -1)
  if [ -n "$APP" ]; then
    APP="$APP/Contents/MacOS/TradingView"
  fi
fi

if [ -z "$APP" ] || [ ! -f "$APP" ]; then
  echo "Error: TradingView not found."
  echo "Checked: /Applications/TradingView.app, ~/Applications/TradingView.app"
  echo ""
  echo "If installed elsewhere, run manually:"
  echo "  /path/to/TradingView.app/Contents/MacOS/TradingView --remote-debugging-port=$PORT"
  exit 1
fi

# One run at a time (04:00 launchd job vs. a manual restart).
LOCK="${TMPDIR:-/tmp}/tv-cdp-launch.lock"
if ! mkdir "$LOCK" 2>/dev/null; then
  echo "Another launch is in progress ($LOCK)."
  exit 1
fi
trap 'rmdir "$LOCK"' EXIT

BUNDLE="${APP%/Contents/MacOS/TradingView}"
# Match only the main binary path, never other processes that mention "TradingView".
running() { pgrep -f "^$APP( |$)" >/dev/null; }

# Graceful quit first (TradingView auto-saves layouts), then TERM, then KILL.
# A second instance would just hand off to the old one and drop the debug flag.
if running; then
  echo "Quitting running TradingView..."
  osascript -e "tell application \"$BUNDLE\" to quit" >/dev/null 2>&1
  for sig in "" TERM KILL; do
    [ -n "$sig" ] && pkill "-$sig" -f "^$APP( |$)"
    for i in $(seq 1 10); do running || break 2; sleep 1; done
  done
  if running; then echo "Error: TradingView did not exit."; exit 1; fi
fi

echo "Found TradingView at: $APP"
echo "Launching with --remote-debugging-port=$PORT ..."
# open(1) hands the app to LaunchServices, so it outlives this script/launchd job.
open -a "$BUNDLE" --args --remote-debugging-port="$PORT"

echo "Waiting for CDP..."
for i in $(seq 1 30); do
  if curl -s -m 2 "http://127.0.0.1:$PORT/json/version" > /dev/null 2>&1; then
    echo "CDP ready at http://127.0.0.1:$PORT"
    # Ensure a chart tab exists: the MCP screener looks for a /chart/ target.
    if command -v node >/dev/null 2>&1 && [ -f "$(dirname "$0")/ensure_chart.mjs" ]; then
      sleep 3
      node "$(dirname "$0")/ensure_chart.mjs" "$PORT" >/dev/null 2>&1 || true
    fi
    exit 0
  fi
  sleep 1
done

echo "Error: CDP not responding after 30s on port $PORT."
exit 1
