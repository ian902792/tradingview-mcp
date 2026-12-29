---
name: pine-develop
description: Full Pine Script development loop — write code, compile, fix errors, iterate. Use when building a new indicator or strategy in TradingView.
---

# Pine Script Development Loop

You are developing a Pine Script indicator or strategy in TradingView. Follow this loop precisely.

## Step 1: Understand the Goal

If not already clear, ask the user:
- What type? (indicator, strategy, library)
- What does it do? (entry/exit logic, overlay, oscillator, etc.)
- Overlay or separate pane?
- Any specific inputs or visual elements?

## Step 2: Open the Script

Use the MCP tools, not `scripts/pine_pull.js` / `scripts/pine_push.js`: those skip chart protection and the unsaved-work guards.

If modifying an existing script: `pine_open` with its name, then `pine_get_source`.

If creating new: `pine_new` with the type (`indicator`, `strategy`, `library`).

## Step 3: Write the Pine Script

Write the complete script. Every script MUST include:
- `//@version=6` header
- Proper `indicator()` or `strategy()` declaration
- All user inputs with `input.*()` functions and groups
- Clear comments for each logical section

For strategies, include:
- `strategy.entry()` and `strategy.exit()` calls
- Position sizing via `strategy()` declaration
- Default commission and slippage settings

## Step 4: Push and Compile

1. `pine_set_source` — for a saved script, pass `target` with its exact name
2. `pine_smart_compile` — adds or updates the script on the chart and reports errors

Compiling changes the chart and can save the script. It and `pine_new` are refused on a protected chart: ask the user before passing `user_approved: true` (see `docs/LAYOUT_SAFETY.md`).

## Step 5: Fix Errors

If errors are reported:
1. Read the error messages (`pine_get_errors`: line number + description)
2. Fix the specific lines
3. `pine_set_source` and `pine_smart_compile` again. If it refuses because a saved script has unsaved changes, `pine_save` first (that overwrites the cloud copy)
4. Repeat until 0 errors

Common Pine Script errors:
- **"Mismatched input"** — usually indentation (Pine uses 4-space indentation, not braces)
- **"Could not find function or function reference"** — typo in function name or wrong version
- **"Undeclared identifier"** — variable used before declaration
- **"Cannot call X with argument type Y"** — wrong parameter type

## Step 6: Verify on Chart

After clean compilation:
1. `capture_screenshot` — take a screenshot to verify it looks right
2. `data_get_strategy_results` — if it's a strategy, check performance
3. Show the user the results

## Step 7: Iterate

If the user wants changes:
1. `pine_get_source` (in case TV modified anything)
2. Edit the code
3. Push + compile (Step 4)
4. Screenshot to verify

IMPORTANT: Always compile after every change. Never claim "done" without a clean compile.
