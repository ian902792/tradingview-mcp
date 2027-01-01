/**
 * The window's buttons. Drill work is replay-drill.js's start/next/finish; TradingView is only
 * touched while a button is being handled, and only on the practice tab.
 */
import * as drill from '../core/replay-drill.js';
import * as tabs from '../core/tab.js';
import { pinTarget, unpinTarget, disconnect } from '../connection.js';
import { loadState, loadSession, saveSession, questionOf, addMark, marks, againList, bank, records, view, questionFile } from './view.js';

export class PanelError extends Error {
  constructor(message, extra = {}) { super(message); this.panel = true; this.extra = extra; }
}

const NO_TAB = '找不到「STL 重播練習」分頁：請在 TradingView 打開它（點一下那個分頁，只留一個）再按一次。';

const MESSAGES = [
  [/^Stale screen/, '畫面已經過期，這次沒有做任何事。請看目前的畫面再按。'],
  [/is no longer showing chart/, '分頁剛剛變動過，沒有點任何分頁。請再按一次。'],
  [/^Wrong layout/, '這個分頁開的不是「STL 重播練習」版面，沒有動任何東西。'],
  [/on the protected list/, '「STL 重播練習」版面在受保護清單上，已拒絕，沒有動任何東西。'],
  [/PROTECTED_LAYOUTS_INVALID/, '受保護版面清單（state/protected-layouts.json）讀不懂，修好前一律拒絕。'],
  [/switching or choosing a broker/, 'TradingView 正在切換或選擇券商，已拒絕。稍後再按一次。'],
  [/a broker may be connected/, '這個分頁可能連著券商，重播會中斷連線，所以拒絕。請先在交易面板斷開券商。'],
  [/is not saved yet/, '上一題還沒存檔，請先接著做完或結束它。'],
  [/already recorded/, '這一題已經有紀錄了。'],
  [/Replay is not available/, '目前的商品或週期不能重播。'],
  [/replay account cannot be read, so/, '讀不到目前的重播帳戶，裡面可能有沒存的掛單。請先在 TradingView 確認。'],
  [/trades or orders that no drill recorded/, '重播帳戶裡有沒記錄到的成交或掛單，換題會清掉。請先在 TradingView 重設重播帳戶。'],
  [/did not switch to/, '圖表沒有換到這一題的商品，請看 TradingView 上有沒有跳出視窗。'],
  [/did not reach the selection date|not the selection date/, '重播沒有停在選股日，請看 TradingView 上有沒有跳出視窗；可以再按一次。'],
  [/Price basis mismatch/, '圖上的收盤和題目的價格單位對不上（分割或除權調整設定），已停下。'],
  [/Incomplete account data/, '讀不到這一題完整的重播帳戶，沒有寫入任何紀錄，這題還開著。請把這題的重播畫面留在練習分頁再按一次。', { can_incomplete: true }],
  [/not showing the replay/, '練習分頁上的重播不是這一題的（換過商品、重新整理過或重播關過），沒有動任何東西。'],
  [/Record not saved/, '存檔失敗，這題還開著。請檢查磁碟空間與紀錄檔權限後再按一次。'],
  [/Another replay drill command is running/, '另一個練習指令正在跑，沒有做任何事。等它結束再按。'],
  [/jump did not finish|chart did not advance|Replay keeps moving/, '快轉沒有完成，已停下。請看 TradingView 的重播工具列後再按一次。'],
  [/question has ended/, '這題已看滿 60 天，請按「結束這題」。'],
  [/No drill in progress/, '目前沒有進行中的題目。'],
  [/future_daily/i, '這一題的後續資料檔缺少或格式不對。'],
  [/TradingView chart target|CDP|ECONNREFUSED|fetch failed|timed out|shell window/i, '連不到 TradingView。請確認 TradingView 開著、是用偵錯埠啟動的。'],
];

/** Chinese for the window. Numbers of unlisted messages are masked: they could be prices or dates. */
export function explain(error) {
  if (error.panel) return { error: error.message, ...error.extra };
  const message = String(error.message || error);
  const hit = MESSAGES.find(([re]) => re.test(message));
  if (hit) return { error: hit[1], ...hit[2] };
  return { error: `沒有完成：${message.replace(/\d/g, '#').slice(0, 200)}` };
}

const WARNINGS = [
  [/^missed_by_day_jump/, '這個事件是整天快轉之後才發現的，圖已經走過那一根了。'],
  [/^jump_overshot/, '快轉超過了預定停下的地方（可能缺 15 分 K）。'],
  [/^late_fill/, '有一筆成交是之後幾根 15 分 K 才發現的。'],
  [/^ema50_insufficient/, '日線不足 50 根，不會偵測跌破 50 日均線。'],
  [/^ema50 is approximate/, '日線不足 150 根，50 日均線只是近似值。'],
  [/^No daily bar/, '缺一根日線，那天的收盤事件沒有檢查。'],
];
const translate = list => (list || []).map(w => WARNINGS.find(([re]) => re.test(w))?.[1] || '有一則沒列出的警告，請看圖確認。');

const defaults = { drill, tabs, pin: pinTarget, unpin: unpinTarget, disconnect, drillDeps: undefined };

// Runs `work` with the connection pinned to the practice tab; returns false when there is none.
async function onPracticeTab(d, work) {
  try {
    const { tabs: list } = await d.tabs.list();
    const hits = list.filter(t => t.chart_id === drill.DRILL_LAYOUT_ID);
    const tab = hits.find(t => t.active) || (hits.length === 1 ? hits[0] : null);
    if (!tab) return false;
    const now = await d.tabs.switchTab({ index: tab.index, tab_key: tab.tab_key, chart_id: drill.DRILL_LAYOUT_ID });
    if (now.chart_id !== drill.DRILL_LAYOUT_ID || !now.tab_id) return false;
    d.pin(now.tab_id);
    try { await work(); } finally { d.unpin(); }
    return true;
  } finally {
    await d.disconnect();
  }
}

const text = (v, max) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : undefined);

const expected = body => ({ attempt_id: body.attempt_id, stop_number: body.stop_number });

// A button from an old screen (double click, a second window) does nothing.
async function current(c, body) {
  const state = await loadState(c);
  if (state?.status !== 'active' || state.attempt_id !== body.attempt_id || state.stops.at(-1)?.stop !== body.stop_number)
    throw new PanelError('畫面已經過期，這次沒有做任何事。請看目前的畫面再按。');
  return state;
}

export function createActions(c, overrides = {}) {
  const d = { ...defaults, ...overrides };
  const deps = extra => ({ dir: c.dir, ...d.drillDeps, ...extra });

  async function start(body) {
    const state = await loadState(c);
    if (state?.status === 'active') throw new PanelError('上一題還沒存檔，請按「接著上次那一題」。');
    const session = await loadSession(c);
    if (body.fresh) Object.assign(session, { done: [], target: [1, 3].includes(body.target) ? body.target : null, mode: body.mode === 'again' ? 'again' : 'next' });
    const questions = await bank(c);
    const log = await records(c, state);
    const again = session.mode === 'again';
    const marked = again ? againList(await marks(c)).find(id => !session.done.some(x => questionOf(x) === id)) : null;
    const q = again ? questions.find(x => x.id === marked)
      : questions.find(x => !log.some(r => r.question?.symbol === x.symbol && r.question?.date === x.date));
    if (!q) throw new PanelError(again ? '沒有標記想再練的題目。' : '20 題都做過了。');
    let result;
    const found = await onPracticeTab(d, async () => {
      result = await d.drill.start({ file: questionFile(c), id: q.id, rerun: again, _deps: deps() });
    });
    if (!found) throw new PanelError(NO_TAB);
    const opened = await loadState(c);
    await saveSession(c, { ...session, view: 'stop', attempt_id: opened.attempt_id, warnings: translate(result.warnings) });
  }

  async function next(body) {
    await current(c, body);
    const decision = text(body.decision, 40);
    if (!decision) throw new PanelError('請先選一個決定。');
    let result;
    const found = await onPracticeTab(d, async () => {
      result = await d.drill.next({ decision, reason: text(body.reason, 500), expect: expected(body), _deps: deps() });
    });
    if (!found) throw new PanelError(NO_TAB);
    const session = await loadSession(c);
    await saveSession(c, { ...session, view: 'stop', attempt_id: body.attempt_id, warnings: translate(result.warnings) });
  }

  async function finish(body) {
    const state = await current(c, body);
    const options = {
      decision: text(body.decision, 40), reason: text(body.reason, 500), incomplete: body.incomplete === true, expect: expected(body),
      remembered: (await marks(c)).some(m => m.attempt_id === state.attempt_id && m.remembered),
    };
    const run = extra => d.drill.finish({ ...options, _deps: deps(extra) });
    let found = false, ran = false;
    try { found = await onPracticeTab(d, () => { ran = true; return run(); }); }
    catch (e) { if (ran) throw e; } // TradingView cannot even be listed: same as no tab
    // No practice tab: finish still runs, unable to read any chart, so it only saves when the user
    // agreed to an incomplete record (or the record is already written).
    if (!found) {
      const unreadable = async () => { throw new Error('practice tab not open'); };
      try { await run({ getReplayApi: unreadable, evaluate: unreadable }); }
      catch (e) {
        if (e.message.startsWith('Incomplete account data')) throw new PanelError(`${NO_TAB}這題還開著，沒有寫入紀錄。`, { can_incomplete: true });
        throw e;
      }
    }
    const session = await loadSession(c);
    const done = [...session.done.filter(id => id !== state.attempt_id), state.attempt_id];
    // The record is written: if this fails, loadSession() recovers the result from the record.
    await saveSession(c, { ...session, view: 'result', attempt_id: state.attempt_id, done, warnings: [] }).catch(() => {});
    // The record is saved; a mark that cannot be written must not turn that into a failure.
    if (state.attempt > 1) await addMark(c, { question_id: state.id, again: false }).catch(() => {});
  }

  // Local files only from here on.
  async function remember(body) {
    const state = await current(c, body);
    await addMark(c, { attempt_id: state.attempt_id, question_id: state.id, remembered: true });
  }

  async function again(body) {
    const record = (await records(c, await loadState(c))).find(r => r.attempt_id === body.attempt_id);
    if (!record) throw new PanelError('找不到這一題的紀錄。');
    await addMark(c, { attempt_id: record.attempt_id, question_id: record.question.id, again: body.again === true });
  }

  async function show(body) {
    const session = await loadSession(c);
    const screen = ['start', 'stop', 'summary'].includes(body.screen) ? body.screen : 'start';
    if (screen === 'stop') {
      const state = await loadState(c);
      if (state?.status !== 'active') throw new PanelError('目前沒有進行中的題目。');
      if (session.attempt_id !== state.attempt_id) Object.assign(session, { attempt_id: state.attempt_id, warnings: [] });
    }
    await saveSession(c, { ...session, view: screen });
  }

  return { start, next, finish, remember, again, show, view: () => view(c) };
}
