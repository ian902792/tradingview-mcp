/**
 * What the practice window shows. Only local files are read here, and only named fields leave:
 * nothing from future_daily.json, and answers.json only for a question whose record is written.
 */
import { readFile, writeFile, appendFile, rename, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { homedir } from 'node:os';

export const drillDir = () => join(homedir(), '.tradingview-mcp', 'replay-drill');
export const bankDir = () => join(homedir(), '.cache', 'swingtradelab-research', 'replay-drill');
const DIFFERS = ['Q05', 'Q09', 'Q14'];

const bare = s => String(s).split(':').pop().toUpperCase();
const readJson = async (path, fallback) => {
  try { return JSON.parse(await readFile(path, 'utf8')); }
  catch (e) {
    if (e.code === 'ENOENT') return fallback;
    // A parse error would quote the file.
    throw new Error(`panel: unreadable ${path}`);
  }
};
const readLines = async (path) => {
  let text;
  try { text = await readFile(path, 'utf8'); }
  catch (e) { if (e.code === 'ENOENT') return []; throw new Error(`panel: unreadable ${path}`); }
  return text.split('\n').filter(Boolean).flatMap(l => { try { return [JSON.parse(l)]; } catch { return []; } });
};

export const loadState = c => readJson(join(c.dir, 'state.json'), null);
export async function loadSession(c) {
  const session = { view: 'start', mode: 'next', target: 3, done: [], warnings: [], attempt_id: null, ...await readJson(join(c.dir, 'panel.json'), {}) };
  // The record was written but this file was not: the record decides.
  const state = await loadState(c);
  const id = session.attempt_id;
  if (id && state?.status === 'finished' && state.attempt_id === id && !session.done.includes(id)
    && (await records(c, state)).some(r => r.attempt_id === id)) Object.assign(session, { view: 'result', done: [...session.done, id], warnings: [] });
  return session;
}
export const questionOf = attemptId => attemptId.split('#')[0];
export async function saveSession(c, session) {
  await mkdir(c.dir, { recursive: true });
  const path = join(c.dir, 'panel.json');
  await writeFile(`${path}.tmp`, JSON.stringify(session));
  await rename(`${path}.tmp`, path);
}
const marksPath = c => join(c.dir, 'marks.jsonl');
export async function addMark(c, mark) {
  await mkdir(c.dir, { recursive: true });
  // The leading newline keeps a half-written earlier line from swallowing this one.
  await appendFile(marksPath(c), `\n${JSON.stringify({ at: new Date().toISOString(), ...mark })}\n`);
}
export const marks = c => readLines(marksPath(c));

const logPath = (c, state) => state?.log_path || join(c.dir, 'log.jsonl');
export const records = async (c, state) => readLines(logPath(c, state));

/** Q01..Q20 of the bank: only what identifies a question. */
export async function bank(c) {
  const data = await readJson(join(c.bank, 'questions.json'), null);
  if (!data?.questions) throw new Error(`panel: no question bank at ${join(c.bank, 'questions.json')}`);
  return data.questions.filter(q => /^Q\d+$/.test(q.id)).sort((a, b) => a.id.localeCompare(b.id))
    .map(q => ({ id: q.id, symbol: q.tv_symbol || q.symbol, date: q.pick_date || q.date }));
}
const recorded = (q, log) => log.some(r => r.question?.symbol === q.symbol && r.question?.date === q.date);

/** Questions marked "again": the latest mark per question wins. */
export function againList(all) {
  const last = new Map();
  for (const m of all) if (m.question_id && typeof m.again === 'boolean') last.set(m.question_id, m.again);
  return [...last].filter(([, v]) => v).map(([id]) => id).sort();
}

/** Shares held, average cost and round trips, from the fills of a record or an account. */
export function trips(fills) {
  const out = [];
  let open = null, short = false;
  for (const f of [...fills].sort((a, b) => a.utm - b.utm)) {
    if (f.b) {
      open ||= { bought: 0, cost: 0, held: 0, sells: [], buys: [] };
      open.bought += f.q; open.cost += f.q * f.p; open.held += f.q; open.buys.push(f);
    } else if (!open || f.q > open.held + 1e-9) {
      short = true;
    } else {
      open.held -= f.q; open.sells.push(f);
      if (open.held <= 1e-9) { out.push(open); open = null; }
    }
  }
  if (open) out.push(open);
  return { trips: out, open, short };
}

// What a fill must have before anything is computed from it.
const known = {
  side: f => typeof f?.b === 'boolean',
  qty: f => Number.isFinite(f?.q) && f.q > 0,
  price: f => Number.isFinite(f?.p) && f.p > 0,
  time: f => Number.isFinite(f?.utm) && f.utm > 0,
};
const complete = f => Object.values(known).every(ok => ok(f));
const newYorkDate = ms => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).format(ms);

/** The fills as they were, in time order. A missing part says so. */
export function fillList(record) {
  const unsure = '看不出來';
  const fills = record.filled_orders || [];
  if (record.fills_unread || (!fills.length && (!record.account_complete || record.trades?.length))) return { text: unsure, rows: [] };
  const rows = [...fills].sort((a, b) => (a?.utm || 0) - (b?.utm || 0)).map(f => ({
    date: known.time(f) ? newYorkDate(f.utm) : unsure,
    side: known.side(f) ? (f.b ? '買' : '賣') : unsure,
    qty: known.qty(f) ? String(f.q) : unsure,
    price: known.price(f) ? String(Math.round(f.p * 100) / 100) : unsure,
  }));
  return rows.length ? { rows } : { text: '沒有成交', rows };
}

/** The user's result in R. `lastBar` is the newest 15m bar the drill saw, in chart prices. */
export function userResult(record, lastBar) {
  const unknown = why => ({ kind: 'unknown', text: `看不出來（${why}）` });
  if (!record.account_complete) return unknown('紀錄不完整，最後一個停點之後的成交沒有記到');
  if (record.fills_unread) return unknown('讀不到成交清單');
  const fills = record.filled_orders || [];
  if (!fills.every(complete)) return unknown('有成交缺少方向、股數、價格或時間');
  const { trips: list, open, short } = trips(fills);
  if (short) return unknown('有賣出超過持股的成交，只支援做多');
  const held = Math.abs(record.position?.qty ?? NaN);
  if (Number.isFinite(held) && Math.abs(held - (open?.held ?? 0)) > 1e-9) return unknown('帳戶持倉和成交清單對不起來');
  if (!fills.length && record.trades?.length) return unknown('帳戶有交易但沒有成交清單');
  if (!list.length) return { kind: 'none', text: '沒有進場' };
  const stop = record.question.stop;
  if (open) {
    const newest = Math.max(...fills.map(f => f.utm));
    if (!(lastBar?.close > 0) || !Number.isFinite(lastBar.time) || !record.last_day || newest / 1000 > lastBar.time + 900) return unknown('還沒出場，而且沒有成交之後的收盤價可以估');
  }
  let r = 0;
  for (const t of list) {
    const entry = t.cost / t.bought, risk = entry - stop;
    if (!(risk > 0)) return unknown('進場均價不高於題目停損，算不出 1R');
    const value = t.sells.reduce((s, f) => s + f.q * f.p, 0) + t.held * (t.held > 1e-9 ? lastBar.close : 0);
    r += (value - t.cost) / (t.bought * risk);
  }
  if (!Number.isFinite(r)) return unknown('數字不完整');
  return { kind: 'r', r: Math.round(r * 100) / 100, estimated: !!open, as_of: record.last_day, trips: list.length,
    entry: Math.round(list[0].cost / list[0].bought * 100) / 100 };
}

/** Only for a written record: the caller has already found it in the log. */
async function ruleResult(c, record) {
  const q = record.question;
  let a;
  try {
    const data = await readJson(join(c.bank, 'answers.json'), null);
    a = data?.answers?.find(x => x.id === q.id && x.pick_date === q.date && bare(x.symbol) === bare(q.symbol));
  } catch { a = null; }
  if (!a) return { available: false };
  if (a.triggered === false) return { available: true, triggered: false };
  if (a.triggered !== true || ![a.r_gross, a.entry_price, a.exit_price].every(Number.isFinite)
    || ![a.entry_date, a.exit_date, a.reason].every(x => typeof x === 'string' && x)) return { available: false };
  // Answer prices are in pick-day units; price_factor turns them into the chart's.
  const chart = p => (Number.isFinite(p) ? Math.round(p * (q.price_factor ?? 1) * 100) / 100 : null);
  return { available: true, triggered: true, r: a.r_gross, entry_date: a.entry_date, entry: chart(a.entry_price),
    exit_date: a.exit_date, exit: chart(a.exit_price), reason: a.reason, still_open: !!a.still_open };
}

// By the order of the stops, not the fill price: buying at the pivot stop's close can fill below
// the pivot. A fill shows up as an event of the first stop made after it.
function waited(record, buy) {
  const unsure = '看不出來';
  const fills = record.filled_orders || [];
  const stops = record.stops || [];
  if (!record.account_complete || record.fills_unread || !stops.length || !fills.every(f => known.side(f) && known.time(f))) return unsure;
  if (!buy) return '沒有進場';
  const has = test => s => s.events?.some(test);
  const pivotAt = stops.findIndex(has(e => e.type === 'pivot'));
  const buyAt = stops.findIndex(has(e => e.type === 'fill' && e.side === 'buy'));
  const early = '沒有（碰到樞紐前就買）';
  // No pivot stop proves nothing if the replay was played on after the last stop, before the buy showed up.
  if (pivotAt < 0) return buyAt < 0 && record.last_bar?.time > stops.at(-1).time ? unsure : early;
  const touched = stops[pivotAt].events.find(e => e.type === 'pivot').bar_time; // seconds
  if (!Number.isFinite(touched) || buyAt === pivotAt) return unsure;
  const before = (buyAt >= 0 && buyAt < pivotAt) || stops.slice(0, pivotAt).some(s => s.position?.qty);
  return before || buy.utm < touched * 1000 ? early : '有（碰到樞紐後才買）';
}

/** Only what the record proves; anything else says so. */
export function processList(record) {
  const out = [];
  const add = (label, value) => out.push({ label, value });
  const stops = record.stops || [];
  add('選股日的決定', stops.find(s => s.stop === 0)?.decision || '沒有記下');
  const fills = record.filled_orders || [];
  const buy = [...fills].filter(f => f?.b === true).sort((a, b) => a.utm - b.utm)[0];
  add('等突破才買', waited(record, buy));
  return out;
}

export async function settlement(c, attemptId, state) {
  // The record file decides: no record, no result and no answers.
  const record = (await records(c, state)).find(r => r.attempt_id === attemptId);
  if (!record) return null; // not saved: nothing to show, and answers stay closed
  const all = await marks(c);
  const id = record.question.id;
  return {
    attempt_id: record.attempt_id, id, symbol: record.question.symbol, date: record.question.date,
    days: record.days_seen ?? record.days, complete: record.account_complete,
    remembered: !!record.remembered,
    differs: DIFFERS.includes(id),
    process: processList(record),
    fills: fillList(record),
    decisions: record.stops.map(s => ({ date: s.date, events: (s.events || []).map(e => e.type), decision: s.decision, reason: s.reason })),
    mine: userResult(record, record.last_bar),
    rule: await ruleResult(c, record),
    again: againList(all).includes(id),
  };
}

/** The whole window, from local files only. */
export async function view(c) {
  const state = await loadState(c);
  const session = await loadSession(c);
  const questions = await bank(c);
  const log = await records(c, state);
  const all = await marks(c);
  const active = state?.status === 'active' ? state : null;
  const next = questions.find(q => !recorded(q, log));
  const out = {
    target: session.target, done: session.done.length, mode: session.mode,
    total: questions.length,
    finished_count: questions.filter(q => recorded(q, log)).length,
    next: next ? { id: next.id, number: questions.indexOf(next) + 1 } : null,
    again: againList(all).filter(id => questions.some(q => q.id === id)),
    again_left: againList(all).some(id => questions.some(q => q.id === id) && !session.done.some(x => questionOf(x) === id)),
    active: null, result: null, summary: null,
    screen: session.view,
  };
  if (active) {
    // While a question is open no result of any kind is sent.
    const stop = active.stops.at(-1);
    const { open, trips: list } = trips(active.report?.filledOrders || []);
    const mine = session.attempt_id === active.attempt_id;
    out.active = {
      attempt_id: active.attempt_id, id: active.id, number: questions.findIndex(q => q.id === active.id) + 1,
      stop_number: stop.stop, date: stop.date, reached: active.day, events: stop.events.map(e => ({ type: e.type, price: e.price, level: e.level, side: e.side, qty: e.qty, date: e.date, bars_late: e.bars_late })),
      close: active.last_bar?.close ?? null, pivot: active.pivot, stop_price: active.stop,
      position: open ? { qty: open.held, average: Math.round(open.cost / open.bought * 100) / 100 } : null,
      exited: !open && list.length > 0,
      passed: active.stops.some(s => s.decision === '不做這檔'),
      ended: !!active.ended || stop.events.some(e => e.type === 'replay_closed'),
      warnings: mine ? session.warnings : [],
      remembered: all.some(m => m.attempt_id === active.attempt_id && m.remembered),
    };
    out.screen = session.view === 'stop' && mine ? 'stop' : 'start';
    return out;
  }
  if (out.screen === 'result' && session.attempt_id) out.result = await settlement(c, session.attempt_id, state);
  if (out.screen === 'summary') {
    out.summary = [];
    for (const id of session.done) {
      const r = await settlement(c, id, state);
      if (r) out.summary.push({ id: r.id, symbol: r.symbol, remembered: r.remembered, mine: r.mine, rule: r.rule });
    }
  }
  if ((out.screen === 'result' && !out.result) || out.screen === 'stop') out.screen = 'start';
  return out;
}

export const resolveContext = (options = {}) => ({ dir: options.dir || drillDir(), bank: options.bank || bankDir() });
export const questionFile = c => join(c.bank, 'questions.json');
