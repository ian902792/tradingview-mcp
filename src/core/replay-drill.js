/**
 * Replay drill: load one practice question, fast-forward to the next event, save the record.
 * Never places an order. future_daily.json only decides which days are walked bar by bar;
 * its values never leave this module.
 */
import { readFile, writeFile, appendFile, mkdir, rename, readdir, link, unlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { evaluate as _evaluate, getReplayApi as _getReplayApi } from '../connection.js';
import { loadProtection, ROOT } from '../layout-safety.js';
import { exactSource, containsSource } from './labels.js';
import { pace, createPacer } from './pace.js';

export const DRILL_LAYOUT_ID = '1MToURvb';
const MAX_DAYS = 60;
const QUIET_DAYS = 10;
const NEAR = 0.005; // days whose range comes this close to a level are walked
const NEXT_BUDGET_MS = 120000;

const API = 'window.TradingViewApi';
const UNWRAP = 'var f=function(v){return v&&typeof v.value===\'function\'?v.value():v;};';

// Runs `js` only while the tab still shows the unprotected drill layout with no real broker. The
// checks and the action share one evaluation, so nothing can change in between.
const guardedJs = (protection, js) => `(function(){ ${UNWRAP}
  var m = ${API}._chartWidgetCollection.metaInfo, uid = m.uid.value(), name = m.name.value();
  if (uid !== ${JSON.stringify(DRILL_LAYOUT_ID)}) return { refused: 'layout', uid: uid };
  if (${JSON.stringify([...protection.ids])}.indexOf(uid) >= 0 || ${JSON.stringify(protection.patterns.map(p => p.source))}
    .some(function(src){ return new RegExp(src, 'i').test(name || ''); })) return { refused: 'protected', name: name };
  var broker;
  try {
    var t = ${API}.trading && ${API}.trading();
    // With no broker the live app holds a plain null in _activeBroker, not a wrapped one.
    if (!t || !('_activeBroker' in t)) broker = 'unreadable';
    else {
      var sw = f(t._switchingBroker), pick = f(t._isPickingDefaultBrokerPending), b = f(t._activeBroker);
      if (sw === true || pick === true) return { refused: 'switching' };
      if (b === null) { if (sw !== false || pick !== false) broker = 'unreadable'; }
      else { var i = f(b.metainfo()); if (!i || i.id !== 'REPLAYBROKER') broker = (i && i.id) || 'unknown'; }
    }
  } catch (e) { broker = 'unreadable: ' + e.message; }
  if (broker) return { refused: 'broker', id: broker };
  return Promise.resolve(${js}).then(function(v){ return { value: v }; });
})()`;

const REFUSALS = {
  layout: r => `Wrong layout: the drill only runs on "STL 重播練習" (${DRILL_LAYOUT_ID}); this tab has ${r.uid ?? 'an unknown layout'}. Open that layout first.`,
  protected: r => `Refused: the layout "${r.name}" is on the protected list.`,
  switching: () => 'Refused: TradingView is switching or choosing a broker in this tab. Try again shortly.',
  broker: r => `Refused: a broker may be connected in this tab (${r.id}). Replay would cut that connection; disconnect it in the Trading Panel first.`,
};

// Which replay is this tab showing right now?
const SESSION_JS = `(function(){ ${UNWRAP} var r = ${API}._replayApi;
  var symbol = function(i) { try { return ${API}.chart(i).symbol(); } catch (e) { return null; } };
  return { attempt: window.__drillAttempt || null, uid: ${API}._chartWidgetCollection.metaInfo.uid.value(),
    symbols: [symbol(0), symbol(1)], started: !!(r && f(r.isReplayStarted())) };
})()`;

// Marks the page as showing this attempt's replay, until replay stops: a later replay of the same
// symbol is another account. One subscription at a time.
const watchReplayJs = (attempt) => `(function(){ var w = ${API}._replayApi.isReplayStarted();
  if (window.__drillUnwatch) window.__drillUnwatch();
  var on = function(v) { if (v) return; window.__drillAttempt = null; window.__drillUnwatch(); };
  window.__drillUnwatch = function(){ w.unsubscribe(on); window.__drillUnwatch = null; };
  w.subscribe(on);
  if (!w.value()) { window.__drillUnwatch(); window.__drillAttempt = null; throw new Error('Replay was closed while the question was opening. Start it again.'); }
  window.__drillAttempt = ${JSON.stringify(attempt)};
  return true;
})()`;

// The replay account, read together with the session it belongs to.
const ACCOUNT_JS = `(function(){ ${UNWRAP}
  var r = ${API}._replayApi;
  var facade = r && f(r.activeReplayStrategyFacade());
  var rep = facade && f(facade.reportData());
  return { replay: ${SESSION_JS}, report: !rep ? null : {
    unread: !Array.isArray(rep.filledOrders) || !Array.isArray(rep.trades), position: rep.position || null, activeOrders: rep.activeOrders || [],
    filledOrders: rep.filledOrders || [], trades: rep.trades || [], performance: (rep.performance && rep.performance.all) || null } };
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
  return { replay: ${SESSION_JS}, daily: read(${BARS(0)}, 0, 400), m15: read(${BARS(1)}, ${Number(since)}, 2000),
    timezone: info.timezone || 'America/New_York', session: info.session || '0930-1600' };
})()`;

const jumpJs = (arg) => `Promise.race([
  Promise.resolve(${API}._replayApi.doJump(${JSON.stringify(arg)})),
  new Promise(function(done){ setTimeout(function(){ done({ status: 'timeout' }); }, 10000); })
]).then(function(r){ return { status: r && r.status, reason: r && r.reason }; })`;

// Replay dialogs. "Continue last replay?" is closed, then the date picker it opens is cancelled;
// its "continue" and "start new" buttons are never pressed. The reset warning after a symbol
// change is confirmed only after the open account was checked against the record file.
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

const bare = s => String(s).split(':').pop().toUpperCase();
// null when the session is this attempt's replay; 'closed' or 'other' otherwise.
function elsewhere(state, session) {
  if (!session?.started) return 'closed';
  const same = session.attempt === state.attempt_id && session.uid === DRILL_LAYOUT_ID
    && session.symbols.every(x => x && bare(x) === bare(state.symbol));
  return same ? null : 'other';
}
const OTHER = 'This tab is not showing the replay this question was started in (another tab, symbol or layout, replay was closed and reopened, or the page was reloaded).';
// A reset account no longer holds fills that were seen earlier.
const wasReset = (state, report) => state.seen.some(k => k.startsWith('o:') && !report.filledOrders.some(o => `o:${o.id}` === k));

// One drill command at a time, across processes; a busy lock is an error, never a wait. Lock files
// are numbered and created atomically, so taking over from a dead process cannot race: only one
// caller can create the next number.
const alive = pid => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
async function locked(d, work) {
  await mkdir(d.dir, { recursive: true });
  const numbers = async () => (await readdir(d.dir)).map(n => Number(n.match(/^lock\.(\d+)$/)?.[1])).filter(Boolean);
  const path = n => join(d.dir, `lock.${n}`);
  const busy = n => new Error(`Another replay drill command is running. Nothing was done; run this again when it has finished. Lock file: ${path(n)} (if you are sure no other drill command is running, delete it by hand).`);
  const top = Math.max(0, ...await numbers());
  if (top) {
    let owner;
    try { owner = JSON.parse(await readFile(path(top), 'utf8')); } catch { throw busy(top); }
    if (!owner.released && alive(owner.pid)) throw busy(top);
  }
  const mine = path(top + 1), tmp = join(d.dir, `lock-tmp.${process.pid}.${Math.random().toString(36).slice(2)}`);
  await writeFile(tmp, JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }));
  try { await link(tmp, mine); }
  catch (e) { if (e.code === 'EEXIST') throw busy(top + 1); throw e; }
  finally { await unlink(tmp); }
  const all = await numbers();
  if (Math.max(...all) > top + 1) { await unlink(mine); throw busy(Math.max(...all)); }
  await Promise.all(all.filter(n => n <= top).map(n => unlink(path(n)).catch(() => {})));
  try { return await work(); }
  finally {
    await writeFile(tmp, JSON.stringify({ released: true }));
    await rename(tmp, mine);
  }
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
// A caller acting on what it showed the user passes `expect`; checked under the command lock.
const checkExpected = (state, expect) => {
  if (expect && (state.attempt_id !== expect.attempt_id || state.stops.at(-1)?.stop !== expect.stop_number))
    throw new Error('Stale screen: the question or stop changed. Nothing was done.');
};
async function activeState(d) {
  const state = await loadState(d);
  if (!state || state.status !== 'active') throw new Error('No drill in progress. Use replay_drill_start first.');
  return state;
}

// Runs a page script behind the guard (see guardedJs).
async function guarded(d, js) {
  const out = await d.run(guardedJs(await loadProtection(d.protectionRoot), js));
  if (out?.refused) throw new Error(REFUSALS[out.refused](out));
  return out?.value;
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

// `bars_late`: 15m bars that had already gone by after the fill when it was noticed.
function newFills(state, report) {
  const events = [];
  const add = (event, time) => {
    const late = state.bar_times.filter(t => t > time / 1000).length;
    if (late) state.warnings.push(`late_fill: a fill from ${new Date(time).toISOString()} was noticed ${late} 15m bar(s) later.`);
    events.push({ ...event, time, bars_late: late });
  };
  for (const o of report?.filledOrders || []) {
    if (state.seen.includes(`o:${o.id}`)) continue;
    state.seen.push(`o:${o.id}`);
    add({ type: 'fill', side: o.b ? 'buy' : 'sell', price: o.p, qty: o.q, comment: o.c }, o.utm);
  }
  for (const t of report?.trades || []) {
    if (!isClosed(t) || state.seen.includes(`t:${tradeKey(t)}`)) continue;
    state.seen.push(`t:${tradeKey(t)}`);
    add({ type: 'trade_closed', entry: t.e.p, exit: t.x.p, qty: t.q, comment: t.x.c }, t.x.tm);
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
    state.bar_times = [...state.bar_times, bar[0]].slice(-200);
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

// Every action that reaches TradingView goes through here: paced (see pace.js), its time written
// down before it is sent, and guarded.
async function act(d, js) {
  const stamp = join(d.dir, 'last-action');
  d.pace.seed(Number(await readFile(stamp, 'utf8').catch(() => NaN)));
  const protection = await loadProtection(d.protectionRoot);
  const out = await d.pace(async () => {
    await writeFile(stamp, String(d.pace.last()));
    return d.run(guardedJs(protection, js));
  });
  if (out?.refused) throw new Error(REFUSALS[out.refused](out));
  return out?.value;
}

// One jump, then wait until the 15m chart really shows a new bar. A failure is never retried.
// The one exception to "one send": the first single step after selecting a date may only complete
// the same bar (normal TradingView behaviour), so that step is sent once more, once per question.
async function jump(d, state, arg) {
  const sends = arg === 1 && !state.stepped ? 2 : 1;
  if (arg === 1) state.stepped = true;
  for (let attempt = 0; attempt < sends; attempt++) {
    const r = await act(d, jumpJs(arg));
    if (r?.status !== 'done') throw new Error(`Replay jump did not finish (status ${r?.status}${r?.reason ? `, ${r.reason}` : ''}). Stopped; check the chart.`);
    for (let i = 0; i < 40; i++) {
      const snap = await d.run(snapshotJs(state.last_time));
      if (!snap.replay.started) return snap; // closed: the caller drops these bars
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

// Checked and switched off in one evaluation.
const PLAY_OFF_JS = `(function(){ ${UNWRAP} var r = ${API}._replayApi; if (f(r.isAutoplayStarted())) r.toggleAutoplay(); return true; })()`;

// Native play off, and no new 15m bar for 400ms.
async function settle(d, state) {
  await guarded(d, PLAY_OFF_JS);
  let last = -1;
  for (let i = 0; i < 25; i++) {
    const snap = await d.run(snapshotJs(state.last_time));
    if (!snap.replay.started) return snap;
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
  const number = (state.stops.at(-1)?.stop ?? 0) + 1;
  state.stops.push({ stop: number, date: state.day, time: state.last_time, events, position: report?.position ?? null, decision: null, reason: null });
  await saveState(d, state);
  const out = result(state, events, snap, report, { stop_number: number, ...extra });
  state.warnings = [];
  await saveState(d, state);
  return out;
}

function note(state, number, decision, reason) {
  if (decision === undefined && reason === undefined) return;
  const stop = state.stops.find(s => s.stop === number);
  if (!stop) throw new Error(`There is no stop number ${number} to attach a decision to.`);
  if (decision !== undefined) stop.decision = decision;
  if (reason !== undefined) stop.reason = reason;
}

export async function next({ _deps, ...options } = {}) {
  const d = resolveDeps(_deps);
  return locked(d, () => runNext(d, options));
}

async function runNext(d, { decision, reason, wait_play, wait_seconds, expect }) {
  const state = await activeState(d);
  checkExpected(state, expect);
  if (state.ended) throw new Error('This question has ended (60 days). Use replay_drill_finish.');
  note(state, state.stops.at(-1)?.stop, decision, reason);
  await saveState(d, state);
  await d.getReplayApi();
  await guarded(d, 'true');
  const future = (await loadFuture(state.future, state)).rows.map(r => ({ date: r.date, high: r.high * state.scale, low: r.low * state.scale, close: r.close * state.scale }));
  const closed = () => stopAt(d, state, [{ type: 'replay_closed' }], null, state.report);
  // The account of this question's replay, or null once replay is closed.
  const account = async () => {
    const { replay, report } = await d.run(ACCOUNT_JS);
    const where = elsewhere(state, replay);
    if (where === 'closed') return null;
    if (where || (report && wasReset(state, report))) throw new Error(`${OTHER} Nothing was done.`);
    if (report) state.report = report;
    return { report };
  };
  if (!(await account())) return closed();

  if (wait_play) {
    const why = await waitForPlay(d, Number(wait_seconds) || 300);
    if (why) return { success: true, events: [{ type: why }], date: state.day };
    if (!(await account())) return closed();
  }

  const started = d.now();
  let snap = await settle(d, state);
  let extra = snap.m15.length ? { overshoot: true } : {};
  let jumped = null;
  for (;;) {
    // Bars are only used while the same replay is still open.
    const where = elsewhere(state, snap.replay);
    if (where === 'closed') return closed();
    if (where) throw new Error(`${OTHER} Nothing was done.`);
    const now = await account();
    if (!now) return closed();
    const { report } = now;
    const events = snap.m15.length ? processBars(state, snap, report) : [];
    if (snap.m15.length) state.last_bar = barObj(snap.m15.at(-1));
    events.push(...newFills(state, report).map(e => ({ ...e, date: state.day })));
    if (jumped?.until && snap.m15.length) {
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
    if (d.now() - started > NEXT_BUDGET_MS) return stopAt(d, state, [{ type: 'time_budget' }], snap, report);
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

export async function start({ _deps, ...options } = {}) {
  const d = resolveDeps(_deps);
  return locked(d, () => runStart(d, options));
}

async function runStart(d, { log_path, rerun, ...input }) {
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
  await guarded(d, 'true');
  if (!(await d.run(`(function(){ ${UNWRAP} return !!f(${API}._replayApi.isReplayAvailable()); })()`)))
    throw new Error('Replay is not available for the current symbol/timeframe.');
  // Changing the symbol resets the replay account. The reset warning is only confirmed once the
  // open account has been read and every trade and order in it is in the record file.
  const open = await d.run(ACCOUNT_JS);
  const verified = open.replay.started;
  if (verified) {
    if (!open.report) throw new Error('The open replay account cannot be read, so it may hold unsaved orders. Check it in TradingView first.');
    const unsaved = open.report.trades.some(t => !previous?.saved_trades?.includes(tradeKey(t)))
      || [...open.report.filledOrders, ...open.report.activeOrders].some(o => !previous?.saved_orders?.includes(o.id));
    if (unsaved) throw new Error('The replay account has trades or orders that no drill recorded; changing the symbol would erase them. Save or reset them in TradingView first.');
    await guarded(d, PLAY_OFF_JS);
  }
  await guarded(d, HIDE_SIDEBAR_JS);

  // Both charts: daily on the left, 15m on the right.
  for (const [i, resolution] of [[0, '1D'], [1, '15']]) {
    if ((await d.run(`${chartJs(i)}.resolution()`)).replace(/^D$/, '1D') !== resolution)
      await act(d, `(${chartJs(i)}.setResolution(${JSON.stringify(resolution)}), true)`);
    await act(d, `(${chartJs(i)}.setSymbol(${JSON.stringify(q.symbol)}), true)`);
    let ok = false;
    for (let n = 0; n < 40 && !ok; n++) {
      await d.sleep(250);
      await guarded(d, dialogJs(verified));
      const now = await d.run(`(function(){ var c = ${chartJs(i)}; return { s: c.symbol(), r: c.resolution() }; })()`);
      ok = bare(now.s) === bare(q.symbol) && String(now.r).replace(/^D$/, '1D') === resolution;
    }
    if (!ok) throw new Error(`Chart ${i} did not switch to ${q.symbol} ${resolution}.`);
  }

  const at = Date.parse(`${q.date}T23:59:59Z`);
  // Not awaited in the page: a dialog may hold the promise until it is closed.
  const select = () => act(d, `(${API}._replayApi.selectDate(${at}), true)`);
  await guarded(d, `(${API}._replayApi.showReplayToolbar(), true)`);
  await select();
  // Replay that was already open keeps showing the previous question's bars for a while, and the
  // two charts change at different times: ready only when both end on the selection date (the 15m
  // one may still be mid-day). Nothing is jumped before that.
  let ready = false, reselected = false, nudged = false, snap, seen = 'no bars';
  const day = b => (b ? localParts(b[0], snap.timezone).date : 'no bar');
  for (let i = 0; i < 80 && !ready; i++) {
    await d.sleep(250);
    const dialog = await guarded(d, dialogJs(verified));
    if (dialog === 'resume_closed') continue;
    // Cancelling the date picker drops the selection, so it is sent again, once.
    if (dialog === 'date_cancelled' && !reselected) { reselected = true; await select(); continue; }
    if (!(await d.run(`(function(){ ${UNWRAP} var r = ${API}._replayApi; return !!f(r.isReplayStarted()) && f(r.currentDate()) != null; })()`))) continue;
    snap = await d.run(snapshotJs(0));
    seen = `daily at ${day(snap.daily.at(-1))}, 15m at ${day(snap.m15.at(-1))}`;
    const [d1, m1] = [day(snap.daily.at(-1)) === q.date, day(snap.m15.at(-1)) === q.date];
    ready = d1 && m1;
    // A first load of history can be slow: one chart still shows the previous question after 8s,
    // so the date is selected again, once.
    if (!ready && d1 !== m1 && i >= 31 && !nudged) { nudged = true; await select(); }
  }
  if (!ready) throw new Error(`Replay did not reach the selection date ${q.date} (${seen}). Nothing was jumped; check the chart for an open dialog, then press it again.`);

  const state = {
    status: 'active', attempt_id: `${q.id}#${attempts + 1}@${new Date(d.now()).toISOString()}`, attempt: attempts + 1,
    id: q.id, symbol: q.symbol, date: q.date, pivot: q.pivot, stop: q.stop, close: q.close, price_factor: q.price_factor ?? 1, future: q.future, log_path: logPath,
    bar_times: [], day: q.date, day_complete: false, dates: [q.date], last_time: 0, fired: [], seen: [], stops: [], quiet: 0, warnings: [],
  };

  // Finish the selection day if the 15m chart is not at its close. Its last bar may only be late to
  // arrive, and a jump from the close would go into the next day: give it 2s first.
  for (let i = 0; i < 8 && !endsSession(snap.m15.at(-1), snap); i++) {
    await d.sleep(250);
    snap = await d.run(snapshotJs(0));
  }
  let last = snap.daily.at(-1);
  state.last_time = snap.m15.at(-1)[0];
  if (!endsSession(snap.m15.at(-1), snap)) {
    await jump(d, state, 'session_end');
    snap = await d.run(snapshotJs(0));
    last = snap.daily.at(-1);
    state.last_time = snap.m15.at(-1)[0];
  }
  // Both charts again: nothing of a later day may be saved or shown.
  if (day(snap.daily.at(-1)) !== q.date || day(snap.m15.at(-1)) !== q.date || !endsSession(snap.m15.at(-1), snap))
    throw new Error(`Replay did not reach the selection date ${q.date}: a chart does not end at its close. Nothing was saved; check the chart, then press it again.`);
  const off = Math.abs(last[4] - q.close) / q.close;
  if (off > NEAR)
    throw new Error(`Price basis mismatch: the chart closed ${q.date} at ${last[4]}, the question says ${q.close} (${(off * 100).toFixed(2)}% apart). Check split/dividend adjustment; stopped here.`);
  state.day_complete = true;
  state.bar_times = snap.m15.map(b => b[0]).slice(-200);
  state.scale = last[4] / q.close; // future_daily follows the question's price basis
  state.last_bar = barObj(snap.m15.at(-1));
  if (snap.daily.length < 50) state.warnings.push(`ema50_insufficient: only ${snap.daily.length} daily bars loaded.`);
  else if (snap.daily.length < 150) state.warnings.push(`ema50 is approximate: only ${snap.daily.length} daily bars loaded.`);
  await d.run(watchReplayJs(state.attempt_id));
  const { report } = await d.run(ACCOUNT_JS);
  state.report = report;
  newFills(state, report);
  state.warnings = state.warnings.filter(w => !w.startsWith('late_fill'));
  // Stop 0: whether to take the question at all is decided on the selection day.
  state.stops.push({ stop: 0, date: q.date, time: state.last_time, events: [{ type: 'selection_day' }], position: report?.position ?? null, decision: null, reason: null });
  await saveState(d, state);
  return result(state, [], snap, report, { stop_number: 0, question: { id: q.id, symbol: q.symbol, date: q.date, pivot: q.pivot, stop: q.stop }, attempt: state.attempt, log_path: logPath });
}

export async function finish({ _deps, ...options } = {}) {
  const d = resolveDeps(_deps);
  return locked(d, () => runFinish(d, options));
}

async function markFinished(d, state, record) {
  state.status = 'finished';
  state.saved_trades = record.trades.map(tradeKey);
  state.saved_orders = [...record.filled_orders, ...record.active_orders].map(o => o.id);
  await saveState(d, state);
  return { success: true, saved_to: state.log_path, attempt: state.attempt, stops: record.stops.filter(s => s.stop > 0).length, trades: record.trades.length,
    active_orders: record.active_orders.length, account_read: record.account_read, account_complete: record.account_complete,
    ...(record.account_complete ? {} : { warning: `INCOMPLETE: ${record.incomplete_reason} Trades and orders after the last stop are missing from this record.` }),
    without_decision: record.stops.filter(s => !s.decision).map(s => s.stop) };
}

// The newest bar the replay shows now; no bar when it cannot be told (unread, or rewound).
function seenAt(state, snap) {
  const bar = snap?.m15.at(-1);
  if (!bar || bar[0] < state.last_time) return { last_bar: null };
  const day = localParts(bar[0], snap.timezone).date;
  const more = new Set(snap.m15.map(b => localParts(b[0], snap.timezone).date).filter(x => x > state.day));
  return { last_day: day, last_bar: barObj(bar), days_seen: state.dates.length - 1 + more.size };
}

async function runFinish(d, { decision, reason, decisions, incomplete, remembered, expect }) {
  const state = await activeState(d);
  checkExpected(state, expect);
  // A retry after the record was written must not append it again.
  const written = (await readRecords(state.log_path).catch(() => [])).find(r => r.attempt_id === state.attempt_id);
  if (written) return markFinished(d, state, written);

  let list = decisions || [];
  if (typeof list === 'string') {
    try { list = JSON.parse(list); } catch { throw new Error('decisions must be a JSON array.'); }
  }
  for (const x of list) note(state, x.stop, x.decision, x.reason);
  note(state, state.stops.at(-1)?.stop, decision, reason);
  await saveState(d, state);

  // Only the account of this question's own replay counts as complete.
  let report = null, problem, seen = { last_bar: null };
  try {
    await d.getReplayApi();
    // Account and bars in one evaluation: the replay may have been played on since the last stop.
    const both = await d.run(`(function(){ var snap = null; try { snap = ${snapshotJs(0)}; } catch (e) {}
      return { account: ${ACCOUNT_JS}, snap: snap }; })()`);
    const now = both.account;
    const where = elsewhere(state, now.replay);
    if (where === 'closed') problem = 'Replay is closed.';
    else if (where) problem = OTHER;
    else if (!now.report) problem = 'The replay account cannot be read.';
    else if (wasReset(state, now.report)) problem = 'The replay account was reset.';
    else { report = now.report; seen = seenAt(state, both.snap); }
  } catch (e) { problem = `TradingView cannot be read (${e.message}).`; }
  if (problem && !incomplete)
    throw new Error(`Incomplete account data, nothing was written and the question stays open. ${problem} Show this question's replay and finish again, or, only if the user agrees to lose what happened after the last stop, pass incomplete: true.`);
  report = report || state.report || null;

  const record = {
    attempt_id: state.attempt_id, attempt: state.attempt, finished_at: new Date(d.now()).toISOString(),
    question: { id: state.id, symbol: state.symbol, date: state.date, pivot: state.pivot, stop: state.stop, close: state.close, price_factor: state.price_factor },
    days: state.dates.length - 1, stops: state.stops,
    account_read: problem ? 'last_stop' : 'live', account_complete: !problem, ...(problem && { incomplete_reason: problem }),
    ...seen, ...(report?.unread && { fills_unread: true }),
    position: report?.position ?? null, trades: report?.trades ?? [], filled_orders: report?.filledOrders ?? [],
    active_orders: report?.activeOrders ?? [], performance: report?.performance ?? null,
    ...(remembered === true && { remembered: true }),
  };
  try {
    await mkdir(dirname(state.log_path), { recursive: true });
    // A cut-off last line must not swallow this record, nor lose the one it holds.
    const before = await readFile(state.log_path, 'utf8').catch(e => { if (e.code === 'ENOENT') return ''; throw e; });
    await appendFile(state.log_path, `${before && !before.endsWith('\n') ? '\n' : ''}${JSON.stringify(record)}\n`);
    if (!(await readRecords(state.log_path)).some(r => r.attempt_id === record.attempt_id)) throw new Error('the record did not read back');
  } catch (e) {
    throw new Error(`Record not saved to ${state.log_path}: ${e.message}. The question stays open; fix this and run replay_drill_finish again.`);
  }
  return markFinished(d, state, record);
}
