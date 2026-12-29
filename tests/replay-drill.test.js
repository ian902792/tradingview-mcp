/**
 * Replay drill against a fake TradingView page (the real page scripts run in node:vm).
 * Nothing here connects to TradingView.
 */
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { createPacer } from '../src/core/pace.js';
import { join } from 'node:path';
import { start, next, finish, ema50, isHalfDay, DRILL_LAYOUT_ID } from '../src/core/replay-drill.js';

const DAY = 86400;
const PER_DAY = 26;
const OPEN = Date.parse('2025-01-02T14:30:00Z') / 1000; // 09:30 New York
const dateOf = i => new Date((OPEN + i * DAY) * 1000).toISOString().slice(0, 10);
const HISTORY = 200; // days 0..199 are history; day 199 is the selection date
const SELECT = HISTORY - 1;

/** Days are calendar days (weekends do not matter here). ranges[d] = {high, low, close} for day SELECT+d. */
function makePage({ ranges = {}, broker = null, layout = DRILL_LAYOUT_ID } = {}) {
  const dayRange = i => ({ high: 101, low: 99, close: 100, ...ranges[i - SELECT] });
  const m15 = [];
  for (let i = SELECT - 1; i <= SELECT + 70; i++) {
    const r = dayRange(i);
    for (let k = 0; k < PER_DAY; k++) {
      // The day's high prints on its 3rd bar, the low on its 5th, the close on its last.
      const high = k === 2 ? r.high : Math.max(100.5, k === PER_DAY - 1 ? r.close : 0);
      const low = k === 4 ? r.low : Math.min(99.5, k === PER_DAY - 1 ? r.close : 1000);
      m15.push({ day: i, v: [OPEN + i * DAY + k * 900, 100, high, low, k === PER_DAY - 1 ? r.close : 100] });
    }
  }
  const p = {
    cursor: -1, old: -1, lag: [0, 0], stale: [0, 0], calls: [], sent: [], clock: () => 0, startSubs: [], on: false,
    get started() { return this.on; }, set started(v) { this.on = v; for (const f of [...this.startSubs]) f(v); }, autoplay: false, subs: [], jumps: [], stuck: 0, onJump: null,
    report: { position: { qty: 0, price: null }, activeOrders: [], filledOrders: [], trades: [], performance: { all: {} } },
    symbols: ['X:OLD', 'X:OLD'], resolutions: ['1D', '15'], layout, broker,
  };
  const shown = (at = p.cursor) => m15.slice(0, at + 1);
  const daily = at => {
    const out = [];
    for (let i = 0; i < SELECT - 1; i++) out.push([OPEN + i * DAY, 100, 101, 99, 100]);
    for (const b of shown(at)) {
      const last = out.at(-1);
      if (last[0] === OPEN + b.day * DAY) { last[2] = Math.max(last[2], b.v[2]); last[3] = Math.min(last[3], b.v[3]); last[4] = b.v[4]; }
      else out.push([OPEN + b.day * DAY, ...b.v.slice(1)]);
    }
    return out;
  };
  const series = list => ({ firstIndex: () => 0, lastIndex: () => list.length - 1, valueAt: i => list[i] });
  const chart = i => ({
    symbol: () => p.symbols[i], resolution: () => p.resolutions[i],
    setSymbol: s => { p.sent.push(p.clock()); p.symbols[i] = s; }, setResolution: r => { p.sent.push(p.clock()); p.resolutions[i] = r; },
    symbolExt: () => ({ timezone: 'UTC', session: '1430-2100' }),
    _chartWidget: { model: () => ({ model: () => ({ mainSeries: () => ({ bars: () => {
      const at = p.stale[i] > 0 && p.stale[i]-- ? p.old : p.cursor;
      return series(i === 0 ? daily(at) : shown(at).map(b => b.v));
    } }) }) }) },
  });
  const watched = get => ({ value: get, subscribe: f => p.subs.push(f), unsubscribe: f => { p.subs = p.subs.filter(x => x !== f); } });
  const replay = {
    isReplayAvailable: () => true, showReplayToolbar() {},
    isReplayStarted: () => ({ value: () => p.started, subscribe: f => p.startSubs.push(f), unsubscribe: f => { p.startSubs = p.startSubs.filter(x => x !== f); } }), currentDate: () => (p.started ? m15[p.cursor].v[0] : null),
    isAutoplayStarted: () => watched(() => p.autoplay), toggleAutoplay: () => { p.autoplay = !p.autoplay; },
    async selectDate(ms) {
      p.sent.push(p.clock());
      // Open replay keeps the old bars for `lag` reads of each chart.
      if (p.started) p.old = p.cursor;
      p.stale = p.started ? [...p.lag] : [0, 0];
      p.started = true;
      p.cursor = m15.findLastIndex(b => b.v[0] <= ms / 1000);
    },
    async doJump(n) {
      p.sent.push(p.clock());
      p.jumps.push(n);
      if (p.stuck > 0) { p.stuck--; return { status: 'done' }; }
      if (n === 'session_end') {
        const day = m15[p.cursor + 1].day;
        while (m15[p.cursor + 1]?.day === day) p.cursor++;
      } else p.cursor += n;
      p.onJump?.(p);
      return { status: 'done' };
    },
    activeReplayStrategyFacade: () => ({ value: () => ({ reportData: () => p.report }) }),
  };
  const window = {
    TradingViewApi: {
      _replayApi: replay, chart,
      _chartWidgetCollection: { metaInfo: { uid: { value: () => p.layout }, name: { value: () => 'STL 重播練習' } } },
      trading: () => p.trading(),
    },
  };
  const context = vm.createContext({ window, document: { querySelector: () => null, querySelectorAll: () => [] }, setTimeout, clearTimeout });
  p.evaluate = async expr => {
    p.calls.push(expr);
    const v = await vm.runInContext(expr, context);
    return v === undefined ? undefined : JSON.parse(JSON.stringify(v));
  };
  // As seen on the live desktop: a plain null when no broker is connected.
  p.trading = () => ({ _activeBroker: p.broker, _switchingBroker: false, _isPickingDefaultBrokerPending: false });
  p.bar = () => m15[p.cursor];
  p.window = window;
  return p;
}

let dir;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'drill-')); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

async function setup(options = {}, { future = options.ranges || {}, q = {} } = {}) {
  const page = makePage(options);
  let clock = 0;
  const _deps = { evaluate: page.evaluate, getReplayApi: async () => {}, sleep: async ms => { clock += ms; }, now: () => clock,
    dir: join(dir, 'drill'), protectionRoot: join(dir, 'state') };
  page.clock = () => clock;
  const rows = Array.from({ length: 60 }, (_, i) => ({ date: dateOf(SELECT + 1 + i), high: 101, low: 99, close: 100, ...future[i + 1] }));
  writeFileSync(join(dir, 'future_daily.json'), JSON.stringify(rows));
  const file = join(dir, 'q.json');
  writeFileSync(file, JSON.stringify({ symbol: 'X:ABC', date: dateOf(SELECT), pivot: 110, stop: 90, close: 100, ...q }));
  return { page, _deps, file, begin: (extra = {}) => start({ file, _deps, ...extra }), next: (extra = {}) => next({ _deps, ...extra }) };
}
const types = r => r.events.map(e => e.type).sort();

describe('replay drill start', () => {
  it('opens at the selection date on both charts', async () => {
    const t = await setup();
    const r = await t.begin();
    assert.equal(r.date, dateOf(SELECT));
    assert.deepEqual(t.page.symbols, ['X:ABC', 'X:ABC']);
  });

  it('refuses a connected broker, an unknown broker state and another layout without touching the chart', async () => {
    for (const options of [{ broker: { metainfo: () => ({ id: 'IBKR' }) } }, { broker: { metainfo: () => { throw new Error('boom'); } } }, { layout: 'other' }]) {
      const t = await setup(options);
      await assert.rejects(() => t.begin(), /Refused|Wrong layout/);
      assert.equal(t.page.sent.length, 0);
    }
    const ok = await setup({ broker: { metainfo: () => ({ id: 'REPLAYBROKER' }) } });
    assert.equal((await ok.begin()).success, true);
  });

  it('reads the broker field as the live app holds it', async () => {
    const flags = { _switchingBroker: false, _isPickingDefaultBrokerPending: false };
    const wrapped = v => ({ value: () => v });
    for (const [trading, refused] of [
      [{ _activeBroker: null, ...flags }, null],
      [{ _activeBroker: wrapped(null), ...flags }, null],
      [{ _activeBroker: wrapped({ metainfo: () => ({ id: 'REPLAYBROKER' }) }), ...flags }, null],
      [{ _activeBroker: wrapped({ metainfo: () => ({ id: 'IBKR' }) }), ...flags }, /IBKR/],
      [{ ...flags }, /unreadable/],
      [null, /unreadable/],
      [{ _activeBroker: null }, /unreadable/],
      [{ _activeBroker: null, ...flags, _switchingBroker: true }, /switching or choosing.*Try again/],
      [{ _activeBroker: null, ...flags, _isPickingDefaultBrokerPending: true }, /switching or choosing/],
    ]) {
      rmSync(join(dir, 'drill'), { recursive: true, force: true });
      const t = await setup();
      t.page.trading = () => trading;
      if (!refused) { assert.equal((await t.begin()).success, true); continue; }
      await assert.rejects(() => t.begin(), refused);
      assert.equal(t.page.sent.length, 0);
    }
  });

  it('refuses a protected layout', async () => {
    mkdirSync(join(dir, 'state'));
    writeFileSync(join(dir, 'state', 'protected-layouts.json'), JSON.stringify({ layouts: [{ id: DRILL_LAYOUT_ID }] }));
    const t = await setup();
    await assert.rejects(() => t.begin(), /protected/);
    assert.equal(t.page.started, false);
  });

  it('reads the question bank and uses the split-adjusted prices from future_daily', async () => {
    const t = await setup();
    writeFileSync(t.file, JSON.stringify({ questions: [{ id: 'Q07', tv_symbol: 'X:ABC', pick_date: dateOf(SELECT), pivot: '220', stop: '180', close: '200' }] }));
    const bars = [{ date: dateOf(SELECT + 1), open: 100, high: 111, low: 99, close: 100 }];
    writeFileSync(join(dir, 'future_daily.json'), JSON.stringify({ questions: [{ id: 'Q07', tv_symbol: 'X:ABC', pick_date: dateOf(SELECT),
      price_factor: 0.5, pick_close: 100, pivot: 110, stop: 90, bars }] }));
    const r = await t.begin({ id: 'Q07' });
    assert.deepEqual([r.question.pivot, r.question.stop], [110, 90]);
    assert.doesNotMatch(JSON.stringify(r), /bars|111/);
    await assert.rejects(() => start({ file: t.file, id: 'Q99', _deps: { ...t._deps, dir: join(dir, 'other') } }), /No question/);
  });

  it('waits for both charts to leave the previous question, moving back or forward', async () => {
    for (const [from, lag] of [[11 * PER_DAY - 1, [2, 7]], [11 * PER_DAY - 1, [7, 2]], [PER_DAY - 1, [2, 7]], [PER_DAY - 1, [7, 2]]]) {
      rmSync(join(dir, 'drill'), { recursive: true, force: true });
      const t = await setup();
      Object.assign(t.page, { started: true, cursor: from, lag });
      const r = await t.begin();
      assert.equal(r.date, dateOf(SELECT));
      assert.equal(t.page.cursor, 2 * PER_DAY - 1);
      assert.deepEqual(t.page.jumps, []);
      assert.deepEqual(t.page.stale, [0, 0]);
    }
  });

  it('fails without any jump when a chart never reaches the selection date', async () => {
    for (const lag of [[0, 1e6], [1e6, 0]]) {
      const t = await setup();
      Object.assign(t.page, { started: true, cursor: 11 * PER_DAY - 1, lag });
      await assert.rejects(() => t.begin(), /did not reach the selection date/);
      assert.deepEqual(t.page.jumps, []);
    }
  });

  it('takes a decision on the selection day, recorded as stop 0', async () => {
    const t = await setup({ ranges: { 1: { high: 111 } } });
    const log = join(dir, 'log.jsonl');
    assert.equal((await t.begin({ log_path: log })).stop_number, 0);
    assert.equal((await t.next({ decision: 'take', reason: 'tight base' })).stop_number, 1);
    const done = await finish({ _deps: t._deps });
    assert.deepEqual(done.without_decision, [1]);
    assert.equal(done.stops, 1);
    const [first] = JSON.parse(readFileSync(log, 'utf8')).stops;
    assert.deepEqual([first.stop, first.events[0].type, first.decision, first.reason], [0, 'selection_day', 'take', 'tight base']);
    await t.begin({ rerun: true });
    assert.deepEqual((await finish({ _deps: t._deps })).without_decision, [0]);
  });

  it('stops on a price basis mismatch', async () => {
    const t = await setup({}, { q: { close: 101 } });
    await assert.rejects(() => t.begin(), /Price basis mismatch/);
  });
});

describe('replay drill next', () => {
  it('jumps quiet days, walks the event day and stops on the exact bar without one extra', async () => {
    const t = await setup({ ranges: { 3: { high: 111 } } });
    await t.begin();
    const r = await t.next();
    assert.deepEqual(types(r), ['pivot']);
    assert.equal(r.date, dateOf(SELECT + 3));
    assert.equal(r.bar_15m.high, 111);
    assert.deepEqual(t.page.jumps, [2 * PER_DAY, 1, 1, 1]);
    assert.deepEqual(r.warnings, []);
    assert.doesNotMatch(JSON.stringify(r), /future/);
  });

  it('reports every event of the same bar at once, and the daily close events at the last bar', async () => {
    const t = await setup({ ranges: { 1: { high: 112, low: 80 } } });
    await t.begin();
    assert.deepEqual(types(await t.next()), ['pivot']);
    assert.deepEqual(types(await t.next()), ['stop']);
    const c = await setup({ ranges: { 1: { close: 95, low: 95 } } });
    rmSync(join(dir, 'drill'), { recursive: true });
    await c.begin();
    const r = await c.next();
    assert.deepEqual(types(r), ['below_ema50']);
    assert.equal(r.day_complete, true);
    const both = makePage({ ranges: { 1: { high: 112 } } });
    rmSync(join(dir, 'drill'), { recursive: true });
    const b = await setup({ ranges: { 1: { high: 112 } } }, { q: { stop: 100.2, pivot: 100.4 } });
    assert.ok(both);
    await b.begin();
    assert.deepEqual(types(await b.next()), ['pivot', 'stop']);
  });

  it('sends the first step once more only for the unchanged-date case', async () => {
    const t = await setup({ ranges: { 1: { high: 111 } } });
    await t.begin();
    t.page.stuck = 1;
    assert.deepEqual(types(await t.next()), ['pivot']);
    assert.equal(t.page.bar().v[2], 111);
  });

  it('never retries a failed or stuck jump', async () => {
    const t = await setup();
    await t.begin();
    t.page.stuck = 99;
    await assert.rejects(() => t.next(), /Timed out/);
    assert.equal(t.page.jumps.length, 1);
  });

  it('merges quiet days into one jump and keeps 0.5s between actions, also across calls', async () => {
    const t = await setup({ ranges: { 8: { high: 111 } } });
    await t.begin();
    await t.next();
    assert.deepEqual(t.page.jumps, [7 * PER_DAY, 1, 1, 1]);
    await t.next();
    for (let i = 1; i < t.page.sent.length; i++) assert.ok(t.page.sent[i] - t.page.sent[i - 1] >= 500, `gap ${i}`);
  });

  it('stops after 10 quiet days and ends at 60', async () => {
    const t = await setup();
    await t.begin();
    const first = await t.next();
    assert.deepEqual(types(first), ['quiet']);
    assert.equal(first.day_number, 10);
    assert.deepEqual(t.page.jumps, [10 * PER_DAY]);
    let r = first;
    while (!r.events.some(e => e.type === 'end')) r = await t.next();
    assert.equal(r.day_number, 60);
    await assert.rejects(() => t.next(), /has ended/);
  });

  it('applies post-entry events: fill, +2R and the 5th close below cost', async () => {
    const ranges = { 2: { high: 121 }, 5: { close: 99.9, low: 99 } };
    const t = await setup({ ranges });
    await t.begin();
    const b = t.page.bar().v[0] * 1000;
    t.page.report = { ...t.page.report, position: { qty: 1, price: 100 }, activeOrders: [],
      trades: [{ e: { p: 100, tm: b, tp: 'le' }, q: 1, x: { c: '' } }] };
    const r = await t.next();
    assert.deepEqual(types(r), ['target_2r']);
    const late = await t.next();
    assert.deepEqual(types(late), ['below_ema50', 'day5_below_cost']);
    assert.equal(late.day_number, 5);
    assert.deepEqual(late.warnings, []);
  });

  it('reports a stop order fill that happens during a jump', async () => {
    const t = await setup({ ranges: { 2: { low: 97 } } });
    await t.begin();
    t.page.report.activeOrders = [{ b: false, st: 98, lm: null }];
    t.page.onJump = p => {
      if (p.bar().v[3] > 98 || p.report.filledOrders.length) return;
      p.report = { ...p.report, activeOrders: [], filledOrders: [{ id: 'o1', b: false, p: 98, q: 1, utm: 1 }] };
    };
    const r = await t.next();
    assert.deepEqual(types(r), ['fill']);
    assert.equal(r.bar_15m.low, 97);
  });

  it('says so when a day jump skipped past an event the future file did not show', async () => {
    const t = await setup({ ranges: { 1: { high: 111 } } }, { future: {} });
    await t.begin();
    const r = await t.next();
    assert.deepEqual(types(r), ['pivot']);
    assert.match(r.warnings.join(), /missed_by_day_jump/);
  });

  it('stops when the user closes replay midway', async () => {
    const t = await setup({ ranges: { 1: { high: 111 } } });
    await t.begin();
    t.page.onJump = p => { if (p.jumps.length === 2) p.started = false; };
    assert.deepEqual(types(await t.next()), ['replay_closed']);
    assert.equal(t.page.jumps.length, 2);
  });

  it('takes the play button as continue: switches it off and checks the extra bars', async () => {
    const t = await setup({ ranges: { 1: { high: 111 } } });
    await t.begin();
    const press = setInterval(() => {
      if (!t.page.subs.length) return;
      clearInterval(press);
      t.page.autoplay = true;
      t.page.cursor += 5; // native play overshoots past the event bar
      for (const f of [...t.page.subs]) f(true);
    }, 5);
    const r = await t.next({ wait_play: true });
    assert.equal(t.page.autoplay, false);
    assert.deepEqual(types(r), ['pivot']);
    assert.equal(r.overshoot, true);
    assert.equal(t.page.calls.filter(c => c.includes('__drillPlay')).length, 1); // waited in the page, not polled
    assert.deepEqual(t.page.jumps, []);
  });
});

describe('replay drill finish', () => {
  it('writes the record with decisions, then allows the next question; a rerun is never silent', async () => {
    const t = await setup({ ranges: { 1: { high: 111 } } });
    const log = join(dir, 'log.jsonl');
    await t.begin({ log_path: log });
    await assert.rejects(() => t.begin(), /not saved yet/);
    await t.next();
    const done = await finish({ decision: 'buy', reason: 'breakout', _deps: t._deps });
    assert.equal(done.stops, 1);
    const record = JSON.parse(readFileSync(log, 'utf8'));
    assert.equal(record.stops[1].decision, 'buy');
    assert.equal(record.stops[1].reason, 'breakout');
    t.page.started = false;
    await assert.rejects(() => t.begin(), /already recorded/);
    assert.equal((await t.begin({ rerun: true })).attempt, 2);
    await finish({ _deps: t._deps });
    assert.equal(readFileSync(log, 'utf8').trim().split('\n').length, 2);
  });

  it('keeps the question open when the record cannot be written', async () => {
    const t = await setup();
    mkdirSync(join(dir, 'blocked'));
    await t.begin();
    const state = join(dir, 'drill', 'state.json');
    writeFileSync(state, JSON.stringify({ ...JSON.parse(readFileSync(state, 'utf8')), log_path: join(dir, 'blocked') }));
    await assert.rejects(() => finish({ _deps: t._deps }), /Record not saved/);
    await assert.rejects(() => t.begin(), /not saved yet/);
  });
});

// The counterexamples of the first review.
const order = (id, extra = {}) => ({ id, b: true, p: 100, q: 1, c: 'Buy', utm: 0, ...extra });
const logOf = () => join(dir, 'log.jsonl');
const records = () => { try { return readFileSync(logOf(), 'utf8').trim().split('\n').map(JSON.parse); } catch { return []; } };

describe('review: finish only saves this replay', () => {
  async function started() {
    const t = await setup();
    await t.begin({ log_path: logOf() });
    return t;
  }
  it('refuses another tab, a closed replay and a reset account, and writes nothing', async () => {
    const t = await started();
    const end = () => finish({ _deps: t._deps });
    t.page.window.__drillAttempt = 'another';
    await assert.rejects(end, /not showing the replay/);
    t.page.window.__drillAttempt = JSON.parse(readFileSync(join(dir, 'drill', 'state.json'), 'utf8')).attempt_id;
    t.page.symbols = ['X:ZZZ', 'X:ZZZ'];
    await assert.rejects(end, /not showing the replay/);
    t.page.symbols = ['X:ABC', 'X:ABC'];
    t.page.started = false;
    await assert.rejects(end, /Incomplete account data.*closed/);
    assert.equal(records().length, 0);
    await assert.rejects(() => t.begin(), /not saved yet/);
    const done = await finish({ incomplete: true, _deps: t._deps });
    assert.equal(done.account_complete, false);
    assert.match(done.warning, /INCOMPLETE/);
    assert.equal(records()[0].account_complete, false);
  });

  it('refuses a replay that was closed and reopened on the same symbol', async () => {
    const t = await started();
    t.page.started = false;
    t.page.started = true;
    t.page.report = { ...t.page.report, trades: [{ e: { p: 321.12, tm: 0, tp: 'le' }, q: 1, x: { c: '' } }] };
    await assert.rejects(() => finish({ _deps: t._deps }), /not showing the replay/);
    await assert.rejects(() => t.next(), /not showing the replay/);
    assert.equal(records().length, 0);
    assert.equal(t.page.startSubs.length, 0);
  });

  it('fails to start when replay closes before the watch is set, leaving no token', async () => {
    const t = await setup();
    const run = t._deps.evaluate;
    const evaluate = async expr => {
      if (expr.includes('__drillUnwatch')) t.page.started = false;
      return run(expr);
    };
    await assert.rejects(() => t.begin({ _deps: { ...t._deps, evaluate } }), /closed while the question was opening/);
    assert.equal(t.page.window.__drillAttempt ?? null, null);
    assert.equal(t.page.startSubs.length, 0);
    await assert.rejects(() => t.next(), /No drill in progress/);
  });

  it('keeps a single replay subscription across questions', async () => {
    const t = await started();
    await finish({ _deps: t._deps });
    await t.begin({ rerun: true });
    assert.equal(t.page.startSubs.length, 1);
  });

  it('records unfilled orders, and blocks the next question while an unrecorded order is open', async () => {
    const t = await started();
    t.page.report.activeOrders = [order('s1', { b: false, st: 95 })];
    assert.equal((await finish({ _deps: t._deps })).active_orders, 1);
    assert.equal(records()[0].active_orders[0].id, 's1');
    t.page.report.activeOrders.push(order('s2', { b: false, st: 94 }));
    const sent = t.page.sent.length;
    await assert.rejects(() => t.begin({ rerun: true }), /no drill recorded/);
    assert.equal(t.page.sent.length, sent);
  });

  it('does not append the same attempt twice', async () => {
    const t = await started();
    const tmp = join(dir, 'drill', 'state.json.tmp');
    let armed = false;
    const run = t._deps.evaluate;
    // The state can no longer be written once the record has been appended.
    const evaluate = async expr => { if (expr.includes('activeReplayStrategyFacade')) armed = true; return run(expr); };
    const now = () => { if (armed) { mkdirSync(tmp, { recursive: true }); armed = false; } return 1; };
    await assert.rejects(() => finish({ _deps: { ...t._deps, evaluate, now } }), /EISDIR/);
    rmSync(tmp, { recursive: true });
    await finish({ _deps: t._deps });
    assert.equal(records().length, 1);
  });
});

describe('review: one command at a time', () => {
  it('fails the second start at once, and takes over the lock of a dead process only', async () => {
    const t = await setup();
    const two = await Promise.allSettled([t.begin(), t.begin()]);
    assert.deepEqual(two.map(r => r.status).sort(), ['fulfilled', 'rejected']);
    assert.match(two.find(r => r.reason).reason.message, /Another replay drill command.*Lock file: .*lock\.\d+.*delete it/);
    const lock = join(dir, 'drill', 'lock.50');
    writeFileSync(lock, JSON.stringify({ pid: process.ppid }));
    await assert.rejects(() => t.next(), /Another replay drill command/);
    writeFileSync(lock, JSON.stringify({ pid: spawnSync(process.execPath, ['-e', '']).pid }));
    assert.equal((await t.next()).success, true);
  });
});

describe('review: the guard runs with every action', () => {
  it('does not jump after the layout was swapped while waiting', async () => {
    const t = await setup();
    await t.begin();
    t.page.onJump = null;
    const press = setInterval(() => {
      if (!t.page.subs.length) return;
      clearInterval(press);
      t.page.layout = 'locked';
      for (const f of [...t.page.subs]) f(true);
    }, 5);
    await assert.rejects(() => t.next({ wait_play: true }), /not showing the replay|Wrong layout/);
    assert.deepEqual(t.page.jumps, []);
  });

  it('stops between two jumps when a broker or a protected name appears', async () => {
    const t = await setup({ ranges: { 1: { high: 111 } } });
    await t.begin();
    t.page.onJump = p => { p.broker = { metainfo: () => ({ id: 'IBKR' }) }; };
    await assert.rejects(() => t.next(), /broker/);
    assert.equal(t.page.jumps.length, 1);
  });

  it('does not open replay when a broker connects after the symbol change', async () => {
    const t = await setup();
    const run = t._deps.evaluate;
    const evaluate = async expr => {
      const out = await run(expr);
      if (expr.includes('.setSymbol(')) t.page.broker = { metainfo: () => ({ id: 'IBKR' }) };
      return out;
    };
    await assert.rejects(() => t.begin({ _deps: { ...t._deps, evaluate } }), /broker/);
    assert.equal(t.page.started, false);
  });
});

describe('review: a closed replay', () => {
  it('uses no bar read after it closed', async () => {
    const t = await setup({ ranges: { 1: { high: 111 } } });
    await t.begin();
    t.page.onJump = p => { p.started = false; p.cursor += 60 * PER_DAY; };
    const r = await t.next();
    assert.deepEqual(types(r), ['replay_closed']);
    assert.equal(r.day_number, 0);
  });
});

describe('review: fills are never swallowed', () => {
  it('reports a fill made while stopped before anything moves', async () => {
    const t = await setup();
    await t.begin();
    t.page.report.filledOrders = [order('m1', { utm: t.page.bar().v[0] * 1000 })];
    const r = await t.next();
    assert.deepEqual(types(r), ['fill']);
    assert.equal(r.events[0].bars_late, 0);
    assert.deepEqual(t.page.jumps, []);
  });

  it('says how late a fill showed up', async () => {
    const t = await setup({ ranges: { 1: { low: 97 } } });
    await t.begin();
    t.page.report.activeOrders = [order('b', { b: false, st: 98 })];
    let at = null;
    t.page.onJump = p => {
      if (at && !p.report.filledOrders.length) p.report = { ...p.report, activeOrders: [], filledOrders: [order('o1', { utm: at })] };
      else if (!at && p.bar().v[3] <= 98) at = p.bar().v[0] * 1000;
    };
    const r = await t.next();
    assert.deepEqual(types(r), ['fill']);
    assert.equal(r.events[0].bars_late, 1);
    assert.match(r.warnings.join(), /late_fill/);
  });
});

describe('review: pacing', () => {
  it('spaces parallel callers', async () => {
    let clock = 0;
    const paced = createPacer({ now: () => clock, sleep: async ms => { clock += ms; } });
    const sent = [];
    await Promise.all([1, 2, 3].map(() => paced(async () => sent.push(clock))));
    assert.deepEqual(sent, [0, 500, 1000]);
  });

  it('counts a send that reported an error, also for the next command', async () => {
    const t = await setup();
    await t.begin();
    t.page.onJump = () => { throw new Error('transport failed'); };
    await assert.rejects(() => t.next(), /transport failed/);
    t.page.onJump = null;
    await t.next();
    for (let i = 1; i < t.page.sent.length; i++) assert.ok(t.page.sent[i] - t.page.sent[i - 1] >= 500, `gap ${i}`);
  });
});

describe('isHalfDay', () => {
  it('knows the US early closes', () => {
    assert.deepEqual(['2025-07-03', '2025-11-28', '2025-12-24', '2025-11-27', '2025-07-07'].map(isHalfDay), [true, true, true, false, false]);
  });
});

describe('ema50', () => {
  it('needs 50 closes', () => {
    assert.equal(ema50(Array(49).fill(1)), null);
    assert.equal(ema50(Array(60).fill(2)).at(-1), 2);
  });
});
