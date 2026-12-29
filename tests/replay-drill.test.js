/**
 * Replay drill against a fake TradingView page (the real page scripts run in node:vm).
 * Nothing here connects to TradingView.
 */
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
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
    cursor: -1, calls: [], sent: [], clock: () => 0, started: false, autoplay: false, subs: [], jumps: [], stuck: 0, onJump: null,
    report: { position: { qty: 0, price: null }, activeOrders: [], filledOrders: [], trades: [], performance: { all: {} } },
    symbols: ['X:OLD', 'X:OLD'], resolutions: ['1D', '15'],
  };
  const shown = () => m15.slice(0, p.cursor + 1);
  const daily = () => {
    const out = [];
    for (let i = 0; i < SELECT - 1; i++) out.push([OPEN + i * DAY, 100, 101, 99, 100]);
    for (const b of shown()) {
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
    _chartWidget: { model: () => ({ model: () => ({ mainSeries: () => ({ bars: () => series(i === 0 ? daily() : shown().map(b => b.v)) }) }) }) },
  });
  const watched = get => ({ value: get, subscribe: f => p.subs.push(f), unsubscribe: f => { p.subs = p.subs.filter(x => x !== f); } });
  const replay = {
    isReplayAvailable: () => true, showReplayToolbar() {},
    isReplayStarted: () => p.started, currentDate: () => (p.started ? m15[p.cursor].v[0] : null),
    isAutoplayStarted: () => watched(() => p.autoplay), toggleAutoplay: () => { p.autoplay = !p.autoplay; },
    async selectDate() { p.sent.push(p.clock()); p.started = true; p.cursor = 2 * PER_DAY - 1; },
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
      _chartWidgetCollection: { metaInfo: { uid: { value: () => layout }, name: { value: () => 'STL 重播練習' } } },
      trading: () => ({ _activeBroker: { value: () => broker } }),
    },
  };
  const context = vm.createContext({ window, document: { querySelector: () => null, querySelectorAll: () => [] }, setTimeout, clearTimeout });
  p.evaluate = async expr => {
    p.calls.push(expr);
    const v = await vm.runInContext(expr, context);
    return v === undefined ? undefined : JSON.parse(JSON.stringify(v));
  };
  p.bar = () => m15[p.cursor];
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
    for (const options of [{ broker: { metainfo: () => ({ id: 'IBKR' }) } }, { broker: undefined }, { layout: 'other' }]) {
      const t = await setup({ ...options });
      if ('broker' in options && options.broker === undefined) t.page.evaluate = null;
      const evaluate = options.broker === undefined && 'broker' in options
        ? async expr => (expr.includes('_activeBroker') ? Promise.reject(new Error('boom')) : makePage().evaluate(expr)) : t._deps.evaluate;
      await assert.rejects(() => t.begin({ _deps: { ...t._deps, evaluate } }), /Refused|Wrong layout/);
      assert.equal(t.page.started, false);
    }
    const ok = await setup({ broker: { metainfo: () => ({ id: 'REPLAYBROKER' }) } });
    assert.equal((await ok.begin()).success, true);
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
    assert.equal(record.stops[0].decision, 'buy');
    assert.equal(record.stops[0].reason, 'breakout');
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
