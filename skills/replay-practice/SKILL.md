---
name: replay-practice
description: Practice trading in TradingView replay mode — step through historical bars, take trades, track P&L. Use when the user wants to practice or backtest manually.
---

# Replay Practice Trading

You are guiding the user through replay-mode practice trading on TradingView.

Steps that change the chart are refused on a protected chart: ask the user before passing `user_approved: true` (see `docs/LAYOUT_SAFETY.md`).

## Before any practice

Collapse TradingView's right-hand panel: it shows today's real price and news. (`replay_drill_start` does this itself.)

## Drill: fast-forward, stop on events

For question-by-question practice. The user places orders in TradingView's order panel; these tools never send one.

**Needs:** the saved layout "STL 重播練習" (`1MToURvb`, left daily, right 15m) open in the active tab, and no broker connected. Opening replay disconnects a broker in that tab.

**Question files:** the bank's `questions.json` with `future_daily.json` beside it (`~/.cache/swingtradelab-research/replay-drill/`). Pass `file` and `id` (e.g. `Q01`). For split stocks the pick-day close, pivot and stop are taken from `future_daily.json`, in TradingView's split-adjusted prices. **Never open, read or show `future_daily.json` or `answers.json`.**

A single question `{"symbol","date","pivot","stop","close"}` also works, with `future_daily.json` as `[{"date","high","low","close"}]` on the same price basis (without `close` it jumps one day at a time).

1. `replay_drill_start` with `file` and `id`.
2. The selection day is stop 0: whether to take this one at all is the most important decision. Ask for the user's decision and a one-sentence reason, then `replay_drill_next` with `decision` and `reason`.
3. After `end`, or when the user wants the next question: `replay_drill_finish`. A new question cannot start until the record is written (default `~/.tradingview-mcp/replay-drill/log.jsonl`). A recorded question needs `rerun: true`.

**Saving:** `replay_drill_finish` only reads the account of the replay the question was started in (same tab, not reloaded, same symbol, still open). Otherwise it fails and the question stays open. `incomplete: true` records just what the last stop saw, marked incomplete: use it only after the user agrees. A new question is refused while the open replay account holds unrecorded trades or orders.

A fill is reported at the start of the next `replay_drill_next`, before anything moves; `bars_late` says how many 15m bars had gone by. Only one drill command runs at a time; a second one fails at once.

**Known limits:** during the few seconds `replay_drill_start` is running, do not place practice orders (a new one can be erased by the reset warning it confirms) and do not edit the protected-layouts list (an action already waiting to be sent still uses the old list).

**Keeping requests low:** quiet days are merged into one jump, actions that reach TradingView are at least 0.5 s apart (fixed), nothing runs unless the user asks, one question at a time, and a failure stops and is reported: do not loop or retry on your own, and do not batch questions.

CLI: `tv replay drill-start --file questions.json --id Q01`, `drill-next --decision hold --reason "..."`, `drill-finish`.

**Events** (all events of the same bar are reported together; "day" means a daily bar):

| Event | Before entry | Holding | After exit |
|---|---|---|---|
| `pivot` high reaches the pivot (once) | yes | | |
| `stop` low reaches the stop (once per phase) | yes | yes | |
| `target_2r` high reaches entry + 2 x (entry - question stop) | | yes | |
| `day5_below_cost` 5th daily bar after entry closes below cost | | yes | |
| `below_ema50` daily close crosses under the 50 EMA | yes | yes | |
| `fill` / `trade_closed` new fill or closed trade | yes | yes | yes |
| `quiet` 10 days with no event | yes | yes | yes |
| `end` 60 trading days | yes | yes | yes |

Close events are judged after the day's last 15m bar. Only long trades are supported (`unsupported_short` otherwise). `ema50` needs 50 daily bars of history; the result warns when it is short.

**Play button instead of typing:** call `replay_drill_next` with `wait_play: true`; the user presses TradingView's play button to continue. For an exact stop use `replay_drill_next` without it (要準確停點請用 drill-next). The tool waits inside the page (no polling, default 300 s), switches native play off at once, but a few 15m bars (about 2 to 3) still go by; they are checked like any others, and an event inside them is reported with `overshoot: true`. Never use native autoplay to fast-forward.

A warning with `missed_by_day_jump` (or `jump_overshot`) means an event was only found after a multi-day jump: tell the user plainly.

## Practice panel (no AI, no typing)

Double-click `scripts/重播練習.command` (macOS): the panel appears inside the "STL 重播練習" tab and runs the same drill (pick, start, decide at each stop, see the result). The terminal window can be closed.

- By hand: `TV_CDP_PORT=9223 node src/cli/index.js replay panel --embed [--background]`. The program ends when "關閉面板" is pressed or the tab, TradingView or the connection goes away (log: `~/.tradingview-mcp/replay-drill/embed.log`). Starting it again only shows the panel again.
- It docks over the bottom "Replay Trading" account panel (fold it to see TradingView's own account panel). With that panel closed or under 250px it stands upright inside the left of the 15m chart. A dragged panel keeps its place; "回到底部" docks it again. A fast-forward shows the date it has reached.
- The pivot and the stop are drawn on both charts while a question is open: locked, not saved with the layout, and only these are removed afterwards.
- If the panel cannot be put in the tab, the `.command` opens the old narrow window instead (`replay panel --open`, on 127.0.0.1; closing its terminal stops it).
- The user opens the "STL 重播練習" tab first; the buttons switch to it and touch no other tab. It never places an order and asks TradingView nothing until a button is pressed.
- Rule results from `answers.json` are read only after the question's record is written.
- Records are the drill's own (plus `remembered`, `last_day`, `last_bar`); "想再練" and "記得這段" marks are appended to `~/.tradingview-mcp/replay-drill/marks.jsonl`.

## Step 1: Setup

1. `chart_set_symbol` — set the desired symbol
2. `chart_set_timeframe` — set the trading timeframe
3. `replay_start` with a date — enter replay mode at the starting point

## Step 2: Pre-Trade Analysis

Before stepping through bars:
1. `data_get_ohlcv` — get the historical context leading up to the replay point
2. Add any indicators the user wants: `chart_manage_indicator`
3. `capture_screenshot` — show the starting chart state

## Step 3: Step Through Bars

Use `replay_step` to advance one bar at a time, or `replay_autoplay` for continuous play (it is a toggle: call it again to pause).

After each significant move:
1. `replay_status` — check current date, position, and P&L
2. Announce what happened (breakout, support test, etc.)

## Step 4: Execute Trades

When the user identifies an entry:
- `replay_trade` with action "buy" or "sell"
- `replay_status` to confirm the position was opened

When the user wants to exit:
- `replay_trade` with action "close"
- `replay_status` to show the P&L

## Step 5: Review

After the practice session:
1. `replay_status` — final P&L summary
2. `capture_screenshot` — capture the final chart state
3. `replay_stop` — exit replay mode

`replay_status` gives only the position and realized P&L, so note each `replay_trade` result as you go to count trades and wins.

Report:
- Total trades taken
- Win/loss record
- Net P&L
- Key lessons from the session

## Tips

- Step through 5-10 bars at a time to find setups, then slow down for entry timing
- Use `replay_autoplay` with speed control for faster scanning
- Add drawings with `draw_shape` to mark entry/exit points for review
