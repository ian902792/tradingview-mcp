/**
 * Replay drill: load one practice question, fast-forward to the next event, save the record.
 * Never places an order. future_daily.json only decides which days are walked bar by bar;
 * its values never leave this module.
 */
import { readFile, writeFile, appendFile, mkdir, rename } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { evaluate as _evaluate, getReplayApi as _getReplayApi } from '../connection.js';
import { loadProtection, isProtected, ROOT } from '../layout-safety.js';
import { exactSource, containsSource } from './labels.js';
import { pace, createPacer } from './pace.js';

export const DRILL_LAYOUT_ID = '1MToURvb';
const MAX_DAYS = 60;
const QUIET_DAYS = 10;
const NEAR = 0.005; // days whose range comes this close to a level are walked
const NEXT_BUDGET_MS = 120000;

const API = 'window.TradingViewApi';
const UNWRAP = 'var f=function(v){return v&&typeof v.value===\'function\'?v.value():v;};';

const BROKER_JS = `(function(){ ${UNWRAP}
  var t = ${API}.trading && ${API}.trading();
  if (!t || !t._activeBroker) return { ok: false, id: 'unreadable' };
  var b = f(t._activeBroker);
  if (b === null) return { ok: true };
  var m = f(b.metainfo());
  return { ok: !!m && m.id === 'REPLAYBROKER', id: (m && m.id) || 'unknown' };
})()`;

const LAYOUT_JS = `(function(){ var m = ${API}._chartWidgetCollection.metaInfo;
  return { uid: m.uid.value(), name: m.name.value() }; })()`;

const REPORT_JS = `(function(){ ${UNWRAP}
  var r = ${API}._replayApi;
  var facade = r && f(r.activeReplayStrategyFacade());
  var rep = facade && f(facade.reportData());
  if (!rep) return null;
  return { position: rep.position || null, activeOrders: rep.activeOrders || [], filledOrders: rep.filledOrders || [],
    trades: rep.trades || [], performance: (rep.performance && rep.performance.all) || null };
})()`;

const chartJs = (i) => `${API}.chart(${i})`;
const BARS = (i) => `${chartJs(i)}._chartWidget.model().model().mainSeries().bars()`;
// Daily bars (last 400) and the 15m bars after `since` (seconds).
const snapshotJs = (since) => `(function(){
  var read = function(bars, from, limit) { var out = [];
    for (var i = bars.lastIndex(); i >= bars.firstIndex() && out.length < limit; i--) {
      var v = bars.valueAt(i); if (!v) continue; if (v[0] <= from) break;
      out.push([v[0], v[1], v[2], v[3], v[4]]); }
    return out.reverse(); };
  var info = ${chartJs(1)}.symbolExt() || {};
  return { daily: read(${BARS(0)}, 0, 400), m15: read(${BARS(1)}, ${Number(since)}, 2000),
    timezone: info.timezone || 'America/New_York', session: info.session || '0930-1600' };
})()`;

const jumpJs = (arg) => `Promise.race([
  Promise.resolve(${API}._replayApi.doJump(${JSON.stringify(arg)})),
  new Promise(function(done){ setTimeout(function(){ done({ status: 'timeout' }); }, 10000); })
]).then(function(r){ return { status: r && r.status, reason: r && r.reason }; })`;

const flag = (name) => `(function(){ ${UNWRAP} var r = ${API}._replayApi; return !!f(r.${name}()); })()`;

// Replay dialogs. "Continue last replay?" is closed, then the date picker it opens is cancelled;
// its "continue" and "start new" buttons are never pressed. The reset warning after a symbol
// change is confirmed: the previous question's record is already saved by then.
const dialogJs = (confirmReset) => `(function(){
  var click = function(el) { el.click(); return true; };
  var re = function(src) { return new RegExp(src, 'i'); };
  var button = function(root, src) { return Array.prototype.find.call(root.querySelectorAll('button'),
    function(b) { return re(src).test(b.textContent.trim()); }); };
  var cancel = ${JSON.stringify(exactSource('cancel'))}, go = ${JSON.stringify(exactSource('continueWord'))};
  var resume = document.querySelector('[data-name="warning-dialog"]');
  if (resume && resume.querySelector('[data-qa-id="start_new-btn"]')) {
    var x = resume.querySelector('[data-name="close"]'); if (x) { window.__drillResume = true; click(x); return 'resume_closed'; } }
  var boxes = Array.prototype.slice.call(document.querySelectorAll('[data-name$="-dialog"], [role="dialog"]'));
  for (var i = 0; i < boxes.length; i++) {
    var c = button(boxes[i], cancel); if (!c) continue;
    var ok = button(boxes[i], go);
    if (${confirmReset ? 'true' : 'false'} && ok && re(${JSON.stringify(containsSource('replayWord'))}).test(boxes[i].textContent)) { click(ok); return 'reset_confirmed'; }
    if (!ok && window.__drillResume && boxes[i].querySelector('input')) { window.__drillResume = false; click(c); return 'date_cancelled'; }
  }
  return null;
})()`;

const HIDE_SIDEBAR_JS = `(function(){ var b = document.querySelector('button[data-name="base"]');
  if (b && b.getAttribute('aria-pressed') === 'true') b.click(); return true; })()`;

// The play button means "continue". One evaluation waits on an in-page subscription (nothing is
// polled), then switches native play straight off; it still overshoots by a few bars.
const waitPlayJs = (ms) => `new Promise(function(done){ var r = ${API}._replayApi, w = r.isAutoplayStarted();
  if (window.__drillPlayOff) window.__drillPlayOff('replaced');
  var timer = null;
  var finish = function(why) { w.unsubscribe(on); clearTimeout(timer); window.__drillPlayOff = null; done(why); };
  var on = function(v) { if (!v) return; finish(null);
    setTimeout(function(){ if (w.value()) r.toggleAutoplay(); }, 0); };
  window.__drillPlayOff = finish;
  timer = setTimeout(function(){ finish('play_timeout'); }, ${Number(ms)});
  w.subscribe(on);
  if (w.value()) on(true);
})`;

function resolveDeps(deps) {
  const evaluate = deps?.evaluate || _evaluate;
  return {
    pace: deps?.now ? createPacer(deps) : pace,
    evaluate,
    run: (js) => evaluate(js, { awaitPromise: true }),
    getReplayApi: deps?.getReplayApi || _getReplayApi,
    sleep: deps?.sleep || (ms => new Promise(r => setTimeout(r, ms))),
    now: deps?.now || Date.now,
    dir: deps?.dir || join(homedir(), '.tradingview-mcp', 'replay-drill'),
    protectionRoot: deps?.protectionRoot || ROOT,
  };
}

const statePath = d => join(d.dir, 'state.json');
async function loadState(d) {
  try { return JSON.parse(await readFile(statePath(d), 'utf8')); }
  catch (e) { if (e.code === 'ENOENT') return null; throw new Error(`Drill state is unreadable (${statePath(d)}): ${e.message}`); }
}
async function saveState(d, state) {
  await mkdir(d.dir, { recursive: true });
  await writeFile(`${statePath(d)}.tmp`, JSON.stringify(state));
  await rename(`${statePath(d)}.tmp`, statePath(d));
}
async function activeState(d) {
  const state = await loadState(d);
  if (!state || state.status !== 'active') throw new Error('No drill in progress. Use replay_drill_start first.');
  return state;
}

async function checkPage(d) {
  const layout = await d.run(LAYOUT_JS);
  if (layout?.uid !== DRILL_LAYOUT_ID)
    throw new Error(`Wrong layout: the drill only runs on "STL 重播練習" (${DRILL_LAYOUT_ID}); this tab has ${layout?.uid ?? 'an unknown layout'}. Open that layout first.`);
  if (isProtected(layout.uid, layout.name, await loadProtection(d.protectionRoot)))
    throw new Error(`Refused: the layout "${layout.name}" is on the protected list.`);
  let broker;
  try { broker = await d.run(BROKER_JS); } catch (e) { broker = { ok: false, id: `unreadable: ${e.message}` }; }
  if (!broker?.ok)
    throw new Error(`Refused: a broker may be connected in this tab (${broker?.id ?? 'unreadable'}). Replay would cut that connection; disconnect it in the Trading Panel first.`);
}

// Future days, sorted. Parse errors are replaced: they could quote the file.
// The question bank keeps every question in one file ({questions: [{id, tv_symbol, pick_date,
// price_factor, pick_close, pivot, stop, bars}]}) in TradingView's split-adjusted prices; `basis`
// then replaces the question's pick-day prices. A plain list of rows has the question's own basis.
async function loadFuture(path, q) {
  let rows, basis = null;
  try {
    let data = JSON.parse(await readFile(path, 'utf8'));
    if (Array.isArray(data.questions)) {
      data = data.questions.find(x => x.id === q.id && x.pick_date === q.date && x.tv_symbol === q.symbol);
      basis = { close: Number(data.pick_close), pivot: Number(data.pivot), stop: Number(data.stop), price_factor: data.price_factor };
      if (![basis.close, basis.pivot, basis.stop].every(n => n > 0)) throw new Error('basis');
    }
    rows = (Array.isArray(data) ? data : data.bars).map(r => Array.isArray(r)
      ? { date: r[0], high: r[2], low: r[3], close: r[4] } : { date: r.date ?? r.time, high: r.high, low: r.low, close: r.close });
    rows = rows.map(r => ({ high: Number(r.high), low: Number(r.low), close: Number(r.close),
      date: typeof r.date === 'number' ? new Date(r.date > 1e11 ? r.date : r.date * 1000).toISOString().slice(0, 10) : String(r.date).slice(0, 10) }));
    if (!rows.length || rows.some(r => !Number.isFinite(r.high) || !Number.isFinite(r.low) || !/^\d{4}-\d\d-\d\d$/.test(r.date))) throw new Error('rows');
  } catch {
    throw new Error(`future_daily file missing, without this question, or not in a known format: ${path}`);
  }
  return { rows: rows.sort((a, b) => a.date.localeCompare(b.date)), basis };
}

const localParts = (sec, timeZone) => {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone, hourCycle: 'h23',
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
    .formatToParts(new Date(sec * 1000)).map(x => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, minute: Number(p.hour) * 60 + Number(p.minute) };
};
// US early closes (13:00 New York): 3 July, the day after Thanksgiving, 24 December, on weekdays.
export function isHalfDay(date) {
  const day = new Date(`${date}T12:00:00Z`);
  const weekday = day.getUTCDay(), md = date.slice(5);
  if (weekday === 0 || weekday === 6) return false;
  if (md === '07-03' || md === '12-24') return true;
  return weekday === 5 && date.slice(5, 7) === '11' && day.getUTCDate() >= 23 && day.getUTCDate() <= 29;
}
const sessionEnd = (date, snap) => {
  if (snap.timezone === 'America/New_York' && isHalfDay(date)) return 780;
  const end = String(snap.session).match(/-(\d\d)(\d\d)/);
  return end ? Number(end[1]) * 60 + Number(end[2]) : 960;
};
const barsInDay = (date, snap) => {
  const open = String(snap.session).match(/^(\d\d)(\d\d)/);
  return Math.ceil((sessionEnd(date, snap) - (open ? Number(open[1]) * 60 + Number(open[2]) : 570)) / 15);
};
const endsSession = (bar, snap) => {
  const { date, minute } = localParts(bar[0], snap.timezone);
  return minute + 15 >= sessionEnd(date, snap);
};

const barObj = b => b && { time: b[0], open: b[1], high: b[2], low: b[3], close: b[4] };

export function ema50(closes) {
  if (closes.length < 50) return null;
  let e = closes.slice(0, 50).reduce((a, b) => a + b, 0) / 50;
  const out = new Array(49).fill(null);
  out.push(e);
  for (let i = 50; i < closes.length; i++) out.push(e += (closes[i] - e) * 2 / 51);
  return out;
}

const tradeKey = t => `${t.e.tm}:${t.e.p}:${t.q}`;
const isClosed = t => !!t.x?.c;

// pre: no entry yet; post: holding during this bar; exited: had a trade, flat.
function phaseAt(report, time) {
  const started = (report?.trades || []).filter(t => t.e.tm / 1000 <= time);
  const trade = started.find(t => !isClosed(t) || t.x.tm / 1000 >= time);
  if (trade) return { phase: 'post', trade };
  return { phase: started.length ? 'exited' : 'pre' };
}

function newFills(state, report) {
  const events = [];
  for (const o of report?.filledOrders || []) {
    if (state.seen.includes(`o:${o.id}`)) continue;
    state.seen.push(`o:${o.id}`);
    events.push({ type: 'fill', side: o.b ? 'buy' : 'sell', price: o.p, qty: o.q, comment: o.c, time: o.utm });
  }
  for (const t of report?.trades || []) {
    if (!isClosed(t) || state.seen.includes(`t:${tradeKey(t)}`)) continue;
    state.seen.push(`t:${tradeKey(t)}`);
    events.push({ type: 'trade_closed', entry: t.e.p, exit: t.x.p, qty: t.q, comment: t.x.c });
  }
  return events;
}

function closeDay(state, snap, report, date, events) {
  state.day_complete = true;
  const i = snap.daily.findIndex(b => localParts(b[0], snap.timezone).date === date);
  if (i < 0) { state.warnings.push(`No daily bar for ${date}; close events not checked.`); return; }
  const at = snap.daily[i], close = at[4];
  const { phase, trade } = phaseAt(report, state.last_time);
  const ema = ema50(snap.daily.slice(0, i + 1).map(b => b[4]));
  if (!ema || ema[i - 1] == null) state.warnings.push(`ema50_insufficient: only ${i + 1} daily bars loaded; the 50 EMA event is not checked.`);
  else if (phase !== 'exited' && snap.daily[i - 1][4] >= ema[i - 1] && close < ema[i])
    events.push({ type: 'below_ema50', close, ema50: Math.round(ema[i] * 100) / 100 });
  if (phase === 'post') {
    const entered = state.dates.indexOf(localParts(trade.e.tm / 1000, snap.timezone).date);
    if (entered >= 0 && state.dates.indexOf(date) - entered === 5 && close < trade.e.p)
      events.push({ type: 'day5_below_cost', close, cost: trade.e.p });
  }
  if (!events.length && date !== state.date && date !== state.event_day && ++state.quiet >= QUIET_DAYS) events.push({ type: 'quiet', days: state.quiet });
  if (state.dates.length - 1 >= MAX_DAYS) events.push({ type: 'end', days: state.dates.length - 1 });
}

// Checks every 15m bar not yet processed, however the chart got there.
function processBars(state, snap, report) {
  const events = [];
  const add = (list, at) => list.forEach(e => events.push({ ...e, date: at.date, bar_time: at.time }));
  for (const bar of snap.m15) {
    if (bar[0] <= state.last_time) continue;
    const { date } = localParts(bar[0], snap.timezone);
    if (date !== state.day) {
      if (!state.day_complete) {
        const closing = [];
        closeDay(state, snap, report, state.day, closing);
        add(closing, { date: state.day, time: state.last_time });
      }
      state.day = date;
      state.day_complete = false;
      state.dates.push(date);
    }
    state.last_time = bar[0];
    const here = [];
    const [, , high, low] = bar;
    const { phase, trade } = phaseAt(report, bar[0]);
    const once = (key, hit, event) => { if (hit && !state.fired.includes(key)) { state.fired.push(key); here.push(event); } };
    if (phase === 'pre') once('pivot', high >= state.pivot, { type: 'pivot', level: state.pivot });
    if (phase !== 'exited') once(`stop_${phase}`, low <= state.stop, { type: 'stop', level: state.stop });
    if (phase === 'post' && trade.e.p > state.stop) {
      const level = Math.round((trade.e.p + 2 * (trade.e.p - state.stop)) * 1e4) / 1e4;
      once('target', high >= level, { type: 'target_2r', level });
    }
    if (endsSession(bar, snap)) closeDay(state, snap, report, date, here);
    add(here, { date, time: bar[0] });
  }
  // A span with a real event in it was not quiet.
  return events.some(e => e.type !== 'quiet') ? events.filter(e => e.type !== 'quiet') : events;
}

// Would this day touch anything that must stop on its own 15m bar?
function touches(state, row, report) {
  const high = row.high * (1 + NEAR), low = row.low * (1 - NEAR);
  const { phase, trade } = phaseAt(report, state.last_time);
  if (phase === 'pre' && !state.fired.includes('pivot') && high >= state.pivot) return true;
  if (phase !== 'exited' && !state.fired.includes(`stop_${phase}`) && low <= state.stop) return true;
  if (phase === 'post' && !state.fired.includes('target') && high >= trade.e.p + 2 * (trade.e.p - state.stop)) return true;
  return (report?.activeOrders || []).some(o => {
    if (o.st != null) return o.b ? high >= o.st : low <= o.st;
    if (o.lm != null) return o.b ? low <= o.lm : high >= o.lm;
    return true; // market order waiting for the next bar
  });
}

/**
 * The next single action: 1 (one 15m bar) on a day that touches a level, otherwise one jump over
 * all the quiet days up to the close before such a day, or up to the close of a day that a close
 * event, the quiet limit or the 60th day falls on. `until` is the last date the jump may reach.
 */
function plan(state, future, report, snap) {
  const rows = future.filter(r => (state.day_complete ? r.date > state.day : r.date >= state.day));
  if (!rows.length || (!state.day_complete && rows[0].date !== state.day)) return { arg: 1 };
  const { phase, trade } = phaseAt(report, state.last_time);
  const closes = snap.daily.filter(b => localParts(b[0], snap.timezone).date < rows[0].date).map(b => b[4]);
  const dates = [...state.dates];
  let bars = 0, quiet = state.quiet, until = null;
  for (const row of rows) {
    if (touches(state, row, report)) break;
    const today = !state.day_complete && row.date === state.day;
    bars += barsInDay(row.date, snap) - (today
      ? barsInDay(row.date, snap) - Math.max(0, Math.round((sessionEnd(row.date, snap) - localParts(state.last_time, snap.timezone).minute - 15) / 15))
      : 0);
    until = row.date;
    if (!dates.includes(row.date)) dates.push(row.date);
    if (row.date !== state.event_day) quiet++;
    // Without future closes the close events cannot be predicted: one day per jump.
    if (!Number.isFinite(row.close) || quiet >= QUIET_DAYS || dates.length - 1 >= MAX_DAYS) break;
    closes.push(row.close);
    const ema = ema50(closes), i = closes.length - 1;
    if (ema && ema[i - 1] != null && phase !== 'exited'
      && closes[i - 1] >= ema[i - 1] * (1 - 1e-6) && row.close < ema[i] * (1 - 1e-6)) break;
    if (phase === 'post') {
      const entered = dates.indexOf(localParts(trade.e.tm / 1000, snap.timezone).date);
      if (entered >= 0 && dates.indexOf(row.date) - entered === 5 && row.close < trade.e.p) break;
    }
  }
  return bars > 0 ? { arg: bars, until } : { arg: 1 };
}

// Every action that reaches TradingView goes through here (see pace.js).
async function act(d, state, js, opts) {
  d.pace.seed(state?.last_action_at);
  const out = await d.pace(() => (opts ? d.evaluate(js, opts) : d.run(js)));
  if (state) state.last_action_at = d.pace.last();
  return out;
}

// One jump, then wait until the 15m chart really shows a new bar. A failure is never retried.
// The one exception to "one send": the first single step after selecting a date may only complete
// the same bar (normal TradingView behaviour), so that step is sent once more, once per question.
async function jump(d, state, arg) {
  const sends = arg === 1 && !state.stepped ? 2 : 1;
  if (arg === 1) state.stepped = true;
  for (let attempt = 0; attempt < sends; attempt++) {
    const r = await act(d, state, jumpJs(arg));
    if (r?.status !== 'done') throw new Error(`Replay jump did not finish (status ${r?.status}${r?.reason ? `, ${r.reason}` : ''}). Stopped; check the chart.`);
    for (let i = 0; i < 40; i++) {
      const snap = await d.run(snapshotJs(state.last_time));
      if (snap.m15.length) {
        await d.sleep(50);
        const again = await d.run(snapshotJs(state.last_time));
        if (again.m15.length === snap.m15.length) return again;
        continue;
      }
      await d.sleep(100);
    }
  }
  throw new Error('Timed out: the chart did not advance after the jump. Stopped; check the replay toolbar.');
}

async function waitForPlay(d, seconds) {
  return d.evaluate(waitPlayJs(seconds * 1000), { awaitPromise: true, timeoutMs: (seconds + 10) * 1000 });
}

// Native play off, and no new 15m bar for 400ms.
async function settle(d, state) {
  if (await d.run(flag('isAutoplayStarted'))) await d.run(`${API}._replayApi.toggleAutoplay(), true`);
  let last = -1;
  for (let i = 0; i < 25; i++) {
    const snap = await d.run(snapshotJs(state.last_time));
    const newest = snap.m15.at(-1)?.[0] ?? state.last_time;
    if (newest === last) return snap;
    last = newest;
    await d.sleep(400);
  }
  throw new Error('Replay keeps moving. Pause it in the replay toolbar, then retry.');
}

function result(state, events, snap, report, extra = {}) {
  return {
    success: true,
    events,
    date: state.day,
    day_number: state.dates.length - 1,
    day_complete: state.day_complete,
    bar_15m: barObj(snap?.m15.at(-1)) ?? state.last_bar,
    daily_bar: barObj(snap?.daily.findLast(b => localParts(b[0], snap.timezone).date === state.day)),
    position: report?.position ?? null,
    active_orders: report?.activeOrders ?? [],
    warnings: [...new Set(state.warnings)],
    ...extra,
  };
}

async function stopAt(d, state, events, snap, report, extra) {
  if (!events.some(e => e.type === 'time_budget' || e.type === 'replay_closed')) { state.quiet = 0; state.event_day = state.day; }
  if (events.some(e => e.type === 'end')) state.ended = true;
  if ((report?.trades || []).some(t => t.e.tp !== 'le'))
    events.push({ type: 'unsupported_short', note: 'Only long trades are supported.' });
  state.stops.push({ stop: state.stops.length + 1, date: state.day, time: state.last_time, events, position: report?.position ?? null, decision: null, reason: null });
  await saveState(d, state);
  const out = result(state, events, snap, report, { stop_number: state.stops.length, ...extra });
  state.warnings = [];
  await saveState(d, state);
  return out;
}

function note(state, number, decision, reason) {
  if (decision === undefined && reason === undefined) return;
  const stop = state.stops[number - 1];
  if (!stop) throw new Error(`There is no stop number ${number} to attach a decision to.`);
  if (decision !== undefined) stop.decision = decision;
  if (reason !== undefined) stop.reason = reason;
}

export async function next({ decision, reason, wait_play, wait_seconds, _deps } = {}) {
  const d = resolveDeps(_deps);
  const state = await activeState(d);
  if (state.ended) throw new Error('This question has ended (60 days). Use replay_drill_finish.');
  note(state, state.stops.length, decision, reason);
  await saveState(d, state);
  await d.getReplayApi();
  await checkPage(d);
  const future = (await loadFuture(state.future, state)).rows.map(r => ({ date: r.date, high: r.high * state.scale, low: r.low * state.scale, close: r.close * state.scale }));
  if (!(await d.run(flag('isReplayStarted')))) throw new Error('Replay is closed. Finish this question with replay_drill_finish.');

  // Orders the user placed while stopped are already known to them, unless bars moved since.
  let report = await d.run(REPORT_JS);
  const idle = (await d.run(snapshotJs(state.last_time))).m15.length === 0;
  if (idle) newFills(state, report);

  if (wait_play) {
    const why = await waitForPlay(d, Number(wait_seconds) || 300);
    if (why) return { success: true, events: [{ type: why }], date: state.day };
    if (!(await d.run(flag('isReplayStarted')))) return { success: true, events: [{ type: 'replay_closed' }], date: state.day };
  }

  const started = d.now();
  let snap = await settle(d, state);
  let extra = snap.m15.length ? { overshoot: true } : {};
  let jumped = null;
  for (;;) {
    if (snap.m15.length) {
      report = await d.run(REPORT_JS);
      if (report) state.report = report;
      const events = processBars(state, snap, report);
      state.last_bar = barObj(snap.m15.at(-1));
      const fills = newFills(state, report).map(e => ({ ...e, date: state.day }));
      events.push(...fills);
      if (jumped?.until) {
        if (events.some(e => ['pivot', 'stop', 'target_2r', 'fill'].includes(e.type)
          || (['below_ema50', 'day5_below_cost'].includes(e.type) && e.date < state.day)))
          state.warnings.push('missed_by_day_jump: an event was found only after jumping the whole day; the chart is already past its bar.');
        if (state.day > jumped.until) {
          state.warnings.push(`jump_overshot: the jump was meant to stop at ${jumped.until} but reached ${state.day} (missing 15m bars?).`);
          events.push({ type: 'jump_overshot', date: state.day });
        }
      }
      if (events.length) return stopAt(d, state, events, snap, report, jumped ? {} : extra);
      await saveState(d, state);
      extra = {};
    }
    if (d.now() - started > NEXT_BUDGET_MS) return stopAt(d, state, [{ type: 'time_budget' }], snap, report);
    if (!(await d.run(flag('isReplayStarted')))) return stopAt(d, state, [{ type: 'replay_closed' }], snap, report);
    report = await d.run(REPORT_JS);
    jumped = plan(state, future, report, await d.run(snapshotJs(state.last_time)));
    try { snap = await jump(d, state, jumped.arg); }
    finally { await saveState(d, state); }
  }
}

async function readRecords(path) {
  let text;
  try { text = await readFile(path, 'utf8'); }
  catch (e) { if (e.code === 'ENOENT') return []; throw new Error(`Record file cannot be read (${path}): ${e.message}`); }
  return text.split('\n').filter(Boolean).flatMap(line => { try { return [JSON.parse(line)]; } catch { return []; } });
}

// The question file holds one question, or the bank's {questions: [...]} picked by id.
async function question({ file, id, symbol, date, pivot, stop, close, future }) {
  let q = { id, symbol, date, pivot, stop, close };
  if (file) {
    try { q = JSON.parse(await readFile(file, 'utf8')); }
    catch (e) { throw new Error(`Question file cannot be read: ${file} (${e.code || 'not valid JSON'})`); }
    if (Array.isArray(q.questions)) {
      q = q.questions.find(x => x.id === id);
      if (!q) throw new Error(`No question with id "${id}" in ${file}. Give the id (e.g. Q01).`);
    }
    q = { ...q, symbol: q.tv_symbol || q.symbol, date: q.pick_date || q.date };
  }
  for (const k of ['pivot', 'stop', 'close']) {
    q[k] = Number(q[k]);
    if (!(q[k] > 0)) throw new Error(`Question needs a positive number for "${k}".`);
  }
  if (!q.symbol || !/^\d{4}-\d\d-\d\d$/.test(q.date || '')) throw new Error('Question needs "symbol" and "date" (YYYY-MM-DD).');
  const futurePath = future || (file && join(dirname(file), 'future_daily.json'));
  if (!futurePath) throw new Error('Give the future_daily file path (future).');
  return { ...q, id: String(q.id || `${q.symbol}|${q.date}`), future: resolve(futurePath) };
}

export async function start({ log_path, rerun, _deps, ...input } = {}) {
  const d = resolveDeps(_deps);
  const previous = await loadState(d);
  if (previous?.status === 'active')
    throw new Error(`Question ${previous.id} is not saved yet. Run replay_drill_finish before starting another.`);
  const q = await question(input);
  const logPath = resolve(log_path || previous?.log_path || join(d.dir, 'log.jsonl'));
  const attempts = (await readRecords(logPath)).filter(r => r.question?.symbol === q.symbol && r.question?.date === q.date).length;
  if (attempts && !rerun) throw new Error(`Question ${q.id} is already recorded ${attempts} time(s). Pass rerun to do it again; the old record is kept.`);
  const { rows, basis } = await loadFuture(q.future, q);
  if (!rows.some(r => r.date > q.date)) throw new Error('future_daily has no day after the selection date.');
  if (basis) Object.assign(q, basis); // the chart's split-adjusted prices

  await d.getReplayApi();
  await checkPage(d);
  if (!(await d.run(`(function(){ ${UNWRAP} return !!f(${API}._replayApi.isReplayAvailable()); })()`)))
    throw new Error('Replay is not available for the current symbol/timeframe.');
  if (await d.run(flag('isReplayStarted'))) {
    const open = await d.run(REPORT_JS);
    const unsaved = (open?.trades || []).filter(t => !previous?.saved_trades?.includes(tradeKey(t)));
    if (unsaved.length) throw new Error('The replay account has trades that no drill recorded; changing the symbol would erase them. Save or reset them in TradingView first.');
    if (await d.run(flag('isAutoplayStarted'))) await d.run(`${API}._replayApi.toggleAutoplay(), true`);
  }
  await d.run(HIDE_SIDEBAR_JS);
  d.pace.seed(previous?.last_action_at);

  // Both charts: daily on the left, 15m on the right.
  const bare = s => String(s).split(':').pop().toUpperCase();
  for (const [i, resolution] of [[0, '1D'], [1, '15']]) {
    if ((await d.run(`${chartJs(i)}.resolution()`)).replace(/^D$/, '1D') !== resolution)
      await act(d, null, `(${chartJs(i)}.setResolution(${JSON.stringify(resolution)}), true)`);
    await act(d, null, `(${chartJs(i)}.setSymbol(${JSON.stringify(q.symbol)}), true)`);
    let ok = false;
    for (let n = 0; n < 40 && !ok; n++) {
      await d.sleep(250);
      await d.run(dialogJs(true));
      const now = await d.run(`(function(){ var c = ${chartJs(i)}; return { s: c.symbol(), r: c.resolution() }; })()`);
      ok = bare(now.s) === bare(q.symbol) && String(now.r).replace(/^D$/, '1D') === resolution;
    }
    if (!ok) throw new Error(`Chart ${i} did not switch to ${q.symbol} ${resolution}.`);
  }

  const at = Date.parse(`${q.date}T23:59:59Z`);
  // Not awaited in the page: a dialog may hold the promise until it is closed.
  const select = () => act(d, null, `(${API}._replayApi.selectDate(${at}), true)`);
  await d.run(`${API}._replayApi.showReplayToolbar(), true`);
  await select();
  let ready = false, reselected = false;
  for (let i = 0; i < 60 && !ready; i++) {
    await d.sleep(250);
    const dialog = await d.run(dialogJs(true));
    if (dialog === 'resume_closed') continue;
    // Cancelling the date picker drops the selection, so it is sent again, once.
    if (dialog === 'date_cancelled' && !reselected) { reselected = true; await select(); continue; }
    ready = await d.run(`(function(){ ${UNWRAP} var r = ${API}._replayApi; return !!f(r.isReplayStarted()) && f(r.currentDate()) != null; })()`);
  }
  if (!ready) throw new Error('Replay did not start at the selection date. Check the chart for an open dialog.');

  const state = {
    status: 'active', attempt_id: `${q.id}#${attempts + 1}@${new Date(d.now()).toISOString()}`, attempt: attempts + 1,
    id: q.id, symbol: q.symbol, date: q.date, pivot: q.pivot, stop: q.stop, close: q.close, price_factor: q.price_factor ?? 1, future: q.future, log_path: logPath,
    last_action_at: d.pace.last(), day: q.date, day_complete: false, dates: [q.date], last_time: 0, fired: [], seen: [], stops: [], quiet: 0, warnings: [],
  };

  // Wait for both series, then finish the selection day if the 15m chart is not at its close.
  let snap, last;
  for (let i = 0; i < 40; i++) {
    snap = await d.run(snapshotJs(0));
    last = snap.daily.at(-1);
    if (last && snap.m15.length && localParts(last[0], snap.timezone).date >= q.date) break;
    await d.sleep(250);
  }
  if (!last || !snap.m15.length) throw new Error('Timed out waiting for the replay bars.');
  const day = b => localParts(b[0], snap.timezone).date;
  state.last_time = snap.m15.at(-1)[0];
  if (day(last) < q.date || (day(last) === q.date && !endsSession(snap.m15.at(-1), snap))) {
    await jump(d, state, 'session_end');
    snap = await d.run(snapshotJs(0));
    last = snap.daily.at(-1);
    state.last_time = snap.m15.at(-1)[0];
  }
  if (day(last) !== q.date) throw new Error(`The replay is at ${day(last)}, not the selection date ${q.date}.`);
  const off = Math.abs(last[4] - q.close) / q.close;
  if (off > NEAR)
    throw new Error(`Price basis mismatch: the chart closed ${q.date} at ${last[4]}, the question says ${q.close} (${(off * 100).toFixed(2)}% apart). Check split/dividend adjustment; stopped here.`);
  state.day_complete = true;
  state.scale = last[4] / q.close; // future_daily follows the question's price basis
  state.last_bar = barObj(snap.m15.at(-1));
  if (snap.daily.length < 50) state.warnings.push(`ema50_insufficient: only ${snap.daily.length} daily bars loaded.`);
  else if (snap.daily.length < 150) state.warnings.push(`ema50 is approximate: only ${snap.daily.length} daily bars loaded.`);
  const report = await d.run(REPORT_JS);
  newFills(state, report);
  await saveState(d, state);
  return result(state, [], snap, report, { question: { id: q.id, symbol: q.symbol, date: q.date, pivot: q.pivot, stop: q.stop }, attempt: state.attempt, log_path: logPath });
}

export async function finish({ decision, reason, decisions, _deps } = {}) {
  const d = resolveDeps(_deps);
  const state = await activeState(d);
  let list = decisions || [];
  if (typeof list === 'string') {
    try { list = JSON.parse(list); } catch { throw new Error('decisions must be a JSON array.'); }
  }
  for (const x of list) note(state, x.stop, x.decision, x.reason);
  note(state, state.stops.length, decision, reason);
  await saveState(d, state);

  // Read the account once more; if replay is already closed, keep what the last stop saw.
  let report = null;
  try { await d.getReplayApi(); if (await d.run(flag('isReplayStarted'))) report = await d.run(REPORT_JS); }
  catch { /* use the cached report */ }
  const live = !!report;
  report = report || state.report || null;

  const record = {
    attempt_id: state.attempt_id, attempt: state.attempt, finished_at: new Date(d.now()).toISOString(),
    question: { id: state.id, symbol: state.symbol, date: state.date, pivot: state.pivot, stop: state.stop, close: state.close, price_factor: state.price_factor },
    days: state.dates.length - 1, stops: state.stops, account_read: live ? 'live' : 'last_stop',
    position: report?.position ?? null, trades: report?.trades ?? [], filled_orders: report?.filledOrders ?? [], performance: report?.performance ?? null,
  };
  try {
    await mkdir(dirname(state.log_path), { recursive: true });
    await appendFile(state.log_path, `${JSON.stringify(record)}\n`);
    if (!(await readRecords(state.log_path)).some(r => r.attempt_id === record.attempt_id)) throw new Error('the record did not read back');
  } catch (e) {
    throw new Error(`Record not saved to ${state.log_path}: ${e.message}. The question stays open; fix this and run replay_drill_finish again.`);
  }
  state.status = 'finished';
  state.saved_trades = record.trades.map(tradeKey);
  await saveState(d, state);
  return { success: true, saved_to: state.log_path, attempt: state.attempt, stops: state.stops.length, trades: record.trades.length,
    account_read: record.account_read, without_decision: state.stops.filter(s => !s.decision).map(s => s.stop) };
}
