import { z } from 'zod';
import { jsonResult } from './_format.js';
import * as core from '../core/replay.js';
import * as drill from '../core/replay-drill.js';
import { booleanParam } from './_schema.js';

export function registerReplayTools(server) {
  server.tool('replay_start', 'Start bar replay mode, optionally at a specific date', {
    date: z.string().optional().describe('Date to start replay from (YYYY-MM-DD format). If omitted, selects first available date.'),
  }, async ({ date }) => {
    try { return jsonResult(await core.start({ date })); }
    catch (err) { return jsonResult({ success: false, error: err.message }, true); }
  });

  server.tool('replay_step', 'Advance one bar in replay mode', {}, async () => {
    try { return jsonResult(await core.step()); }
    catch (err) { return jsonResult({ success: false, error: err.message }, true); }
  });

  server.tool('replay_autoplay', 'Toggle autoplay in replay mode, optionally set speed', {
    speed: z.coerce.number().optional().describe('Autoplay delay in ms (lower = faster). Valid values: 100, 143, 200, 300, 1000, 2000, 3000, 5000, 10000. Leave empty to just toggle.'),
  }, async ({ speed }) => {
    try { return jsonResult(await core.autoplay({ speed })); }
    catch (err) { return jsonResult({ success: false, error: err.message }, true); }
  });

  server.tool('replay_stop', 'Stop replay and return to realtime', {}, async () => {
    try { return jsonResult(await core.stop()); }
    catch (err) { return jsonResult({ success: false, error: err.message }, true); }
  });

  server.tool('replay_trade', 'Execute a trade action in replay mode (buy, sell, or close position)', {
    action: z.string().describe('Trade action: buy, sell, or close'),
  }, async ({ action }) => {
    try { return jsonResult(await core.trade({ action })); }
    catch (err) { return jsonResult({ success: false, error: err.message }, true); }
  });

  const run = fn => async args => {
    try { return jsonResult(await fn(args)); }
    catch (err) { return jsonResult({ success: false, error: err.message }, true); }
  };

  server.tool('replay_drill_start', 'Replay drill: load one question into the "STL 重播練習" layout and open replay at the selection date. Refused when a broker is connected.', {
    file: z.string().optional().describe('Question bank questions.json (give id) or one question {symbol, date, pivot, stop, close, id?}. Instead of the separate fields.'),
    id: z.string().optional().describe('Question id in the bank, e.g. Q01'),
    symbol: z.string().optional(), date: z.string().optional().describe('Selection date YYYY-MM-DD'),
    pivot: z.coerce.number().optional(), stop: z.coerce.number().optional(),
    close: z.coerce.number().optional().describe('Daily close on the selection date, for the price-basis check'),
    future: z.string().optional().describe('future_daily.json path (default: beside the question file). Never read or show this file yourself.'),
    log_path: z.string().optional().describe('Record file (JSONL). Default ~/.tradingview-mcp/replay-drill/log.jsonl'),
    rerun: booleanParam().optional().describe('Run an already recorded question again (adds a new record)'),
  }, run(drill.start));

  server.tool('replay_drill_next', 'Replay drill: fast-forward to the next event and stop there. Returns events, date, bar and position.', {
    decision: z.string().optional().describe("User's decision at the previous stop"),
    reason: z.string().optional().describe('One sentence why'),
    wait_play: booleanParam().optional().describe("First wait for the user to press TradingView's play button, which means continue. Native play overshoots by a few bars; for an exact stop use replay_drill_next without it (要準確停點請用 drill-next)."),
    wait_seconds: z.coerce.number().optional().describe('How long wait_play waits (default 300)'),
  }, run(drill.next));

  server.tool('replay_drill_finish', 'Replay drill: append this question\'s trades, stops and decisions to the record file. Required before the next question.', {
    decision: z.string().optional(), reason: z.string().optional(),
    incomplete: booleanParam().optional().describe('Only after the user agrees: record what the last stop saw, marked incomplete, when this replay can no longer be read'),
    decisions: z.string().optional().describe('JSON array [{"stop":1,"decision":"...","reason":"..."}] for earlier stops'),
  }, run(drill.finish));

  server.tool('replay_status', 'Get current replay mode status', {}, async () => {
    try { return jsonResult(await core.status()); }
    catch (err) { return jsonResult({ success: false, error: err.message }, true); }
  });
}
