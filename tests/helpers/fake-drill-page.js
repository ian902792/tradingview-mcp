/** A fake TradingView page for the replay drill: the real page scripts run in node:vm. */
import vm from 'node:vm';
import { DRILL_LAYOUT_ID } from '../../src/core/replay-drill.js';

export const DAY = 86400;
export const PER_DAY = 26;
export const OPEN = Date.parse('2025-01-02T14:30:00Z') / 1000; // 09:30 New York
export const dateOf = i => new Date((OPEN + i * DAY) * 1000).toISOString().slice(0, 10);
export const HISTORY = 200; // days 0..199 are history; day 199 is the selection date
export const SELECT = HISTORY - 1;

/** Days are calendar days (weekends do not matter here). ranges[d] = {high, low, close} for day SELECT+d. */
export function makePage({ ranges = {}, broker = null, layout = DRILL_LAYOUT_ID } = {}) {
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
    cursor: -1, old: -1, lag: [0, 0], stale: [0, 0], selects: 0, relag: null, short: 0, calls: [], sent: [], clock: () => 0, startSubs: [], on: false,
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
      // `short`: reads of the 15m chart that still lack its newest bar.
      return series(i === 0 ? daily(at) : shown(p.short > 0 && p.short-- ? at - 1 : at).map(b => b.v));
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
      if (p.selects++) p.lag = p.relag ?? p.lag;
      // A chart still showing older bars keeps them.
      if (p.started && !p.stale.some(n => n > 0)) p.old = p.cursor;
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
