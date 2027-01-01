/**
 * The drill practice window against the fake TradingView page and made-up questions.
 * Nothing here connects to TradingView.
 */
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, mkdirSync, chmodSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { request } from 'node:http';
import { spawn } from 'node:child_process';
import { createActions, explain } from '../src/panel/actions.js';
import { startPanel, runPanel, openWindow } from '../src/panel/server.js';
import { userResult, processList, fillList, trips, view } from '../src/panel/view.js';
import { startFakeCdp } from './helpers/fake-cdp.js';
import { DRILL_LAYOUT_ID } from '../src/core/replay-drill.js';
import { makePage, dateOf, SELECT } from './helpers/fake-drill-page.js';

// Values that exist only in the files that must stay closed while a question is open.
const SECRET = ['7.77', '913.5', '924.5', '135.79', 'SECRETREASON'];

let dir, ctx;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'panel-'));
  ctx = { dir: join(dir, 'drill'), bank: join(dir, 'bank') };
  mkdirSync(ctx.bank);
  const q = (id, symbol) => ({ id, tv_symbol: symbol, pick_date: dateOf(SELECT), pivot: '220', stop: '180', close: '200' });
  const questions = [q('Q01', 'X:ABC'), q('Q02', 'X:DEF'), q('S01', 'X:SPARE')];
  writeFileSync(join(ctx.bank, 'questions.json'), JSON.stringify({ questions }));
  const bars = Array.from({ length: 60 }, (_, i) => ({ date: dateOf(SELECT + 1 + i), high: 101, low: 99, close: i === 40 ? 135.79 : 100 }));
  writeFileSync(join(ctx.bank, 'future_daily.json'), JSON.stringify({ questions: questions.map(x => ({ id: x.id, tv_symbol: x.tv_symbol, pick_date: x.pick_date,
    price_factor: 0.5, pick_close: 100, pivot: 110, stop: 90, bars })) }));
  writeFileSync(join(ctx.bank, 'answers.json'), JSON.stringify({ answers: [{ id: 'Q01', symbol: 'ABC', pick_date: dateOf(SELECT), triggered: true,
    r_gross: 7.77, entry_date: '2099-01-01', entry_price: 1827, exit_date: '2099-02-01', exit_price: 1849, reason: 'SECRETREASON', still_open: false }] }));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function setup({ tabList, page = makePage({ ranges: { 2: { high: 111, low: 99, close: 100 } } }) } = {}) {
  let clock = 0;
  page.clock = () => clock;
  const log = [];
  const tabs = {
    list: async () => ({ tabs: tabList ?? [{ index: 0, active: false, chart_id: 'OTHER' }, { index: 1, active: false, chart_id: DRILL_LAYOUT_ID }] }),
    switchTab: async ({ index }) => { log.push(`switch ${index}`); return { chart_id: DRILL_LAYOUT_ID, tab_id: 'T1' }; },
  };
  const actions = createActions(ctx, { tabs, pin: id => log.push(`pin ${id}`), unpin: () => log.push('unpin'), disconnect: async () => {},
    drillDeps: { evaluate: page.evaluate, getReplayApi: async () => {}, sleep: async ms => { clock += ms; }, now: () => clock, protectionRoot: join(dir, 'state') } });
  return { page, actions, log };
}
const ids = async () => { const { active } = await view(ctx); return { attempt_id: active.attempt_id, stop_number: active.stop_number }; };
const records = () => (existsSync(join(ctx.dir, 'log.jsonl')) ? readFileSync(join(ctx.dir, 'log.jsonl'), 'utf8').split('\n').filter(Boolean).map(JSON.parse) : []);
const clean = value => { for (const s of SECRET) assert.ok(!JSON.stringify(value).includes(s), `leaked ${s}`); };
const begin = { mode: 'next', target: 3, fresh: true };

describe('replay panel: flow', () => {
  it('starts on the practice tab, shows nothing of the answers until saved, then both results', async () => {
    const t = setup();
    await t.actions.start(begin);
    assert.deepEqual(t.log, ['switch 1', 'pin T1', 'unpin']);
    let v = await t.actions.view();
    assert.equal(v.screen, 'stop');
    assert.deepEqual([v.active.id, v.active.pivot, v.active.stop_price, v.active.stop_number], ['Q01', 110, 90, 0]);
    clean(v);
    await t.actions.next({ ...await ids(), decision: '突破樞紐才買' });
    v = await t.actions.view();
    assert.ok(v.active.events.some(e => e.type === 'pivot'));
    assert.equal(v.result, null);
    clean(v);
    await t.actions.remember(await ids());
    await t.actions.finish({ ...await ids(), decision: '這次不買' });
    v = await t.actions.view();
    assert.equal(v.screen, 'result');
    assert.deepEqual(v.result.mine, { kind: 'none', text: '沒有進場' });
    // Answer prices are in pick-day units; the chart's are half (price_factor 0.5).
    assert.deepEqual([v.result.rule.r, v.result.rule.entry, v.result.rule.exit], [7.77, 913.5, 924.5]);
    assert.equal(records().length, 1);
    assert.equal(records()[0].remembered, true);
    assert.equal(v.result.remembered, true);

    await t.actions.again({ attempt_id: v.result.attempt_id, again: true });
    await t.actions.show({ screen: 'start' });
    v = await t.actions.view();
    assert.deepEqual([v.again, v.next], [['Q01'], { id: 'Q02', number: 2 }]);
    // A rerun of the saved question keeps the old record and shows none of its results while open.
    await t.actions.start({ mode: 'again', target: 1, fresh: true });
    clean(await t.actions.view());
    await t.actions.finish(await ids());
    assert.equal(records().length, 2);
    assert.deepEqual((await view(ctx)).again, []);
  });

  it('survives a restart in the middle of a question', async () => {
    const t = setup();
    await t.actions.start(begin);
    await t.actions.show({ screen: 'start' });
    const again = setup({ page: t.page });
    let v = await again.actions.view();
    assert.deepEqual([v.screen, v.active.id], ['start', 'Q01']);
    assert.deepEqual(again.log, [], 'reading the state touches nothing');
    await assert.rejects(() => again.actions.start(begin), /還沒存檔/);
    await again.actions.show({ screen: 'stop' });
    v = await again.actions.view();
    assert.equal(v.screen, 'stop');
    await again.actions.next({ ...await ids(), decision: '先觀察' });
    assert.ok((await view(ctx)).active.stop_number > 0);
  });

  it('does nothing for a button of an old screen or without a decision', async () => {
    const t = setup();
    await t.actions.start(begin);
    const old = await ids();
    await assert.rejects(() => t.actions.next(old), /先選/);
    await t.actions.next({ ...old, decision: '先觀察' });
    const jumps = t.page.jumps.length;
    await assert.rejects(() => t.actions.next({ ...old, decision: '先觀察' }), /過期/);
    await assert.rejects(() => t.actions.finish(old), /過期/);
    assert.equal(t.page.jumps.length, jumps);
    assert.equal(records().length, 0);
  });

  it('stays on the question when the record cannot be written', async () => {
    const t = setup();
    await t.actions.start(begin);
    writeFileSync(join(ctx.dir, 'log.jsonl'), '');
    chmodSync(join(ctx.dir, 'log.jsonl'), 0o400);
    const now = await ids();
    await assert.rejects(() => t.actions.finish(now), e => /存檔失敗/.test(explain(e).error));
    const v = await view(ctx);
    assert.deepEqual([v.screen, v.active.id, v.result], ['stop', 'Q01', null]);
    clean(v);
    chmodSync(join(ctx.dir, 'log.jsonl'), 0o600);
    await t.actions.finish(now);
    assert.equal(records().length, 1);
  });

  it('touches nothing when the practice tab is not open', async () => {
    const t = setup({ tabList: [{ index: 0, active: true, chart_id: 'OTHER' }] });
    await assert.rejects(() => t.actions.start(begin), /找不到「STL 重播練習」分頁/);
    assert.deepEqual([t.log, t.page.calls.length], [[], 0]);

    const open = setup();
    await open.actions.start(begin);
    const gone = setup({ page: open.page, tabList: [] });
    const calls = open.page.calls.length;
    const now = await ids();
    await assert.rejects(() => gone.actions.finish(now), e => explain(e).can_incomplete === true);
    assert.equal(records().length, 0);
    await gone.actions.finish({ ...now, incomplete: true });
    assert.equal(records()[0].account_complete, false);
    assert.equal(open.page.calls.length, calls);
    assert.match((await view(ctx)).result.mine.text, /紀錄不完整/);

    // TradingView closed altogether: the same choice is offered.
    await open.actions.start({ ...begin, fresh: false });
    const closed = createActions(ctx, { tabs: { list: async () => { throw new Error('fetch failed'); } }, disconnect: async () => {} });
    await assert.rejects(async () => closed.finish(await ids()), e => explain(e).can_incomplete === true);
    assert.equal(records().length, 1);
  });

  it('shows a broker refusal in Chinese and leaves the chart alone', async () => {
    const t = setup({ page: makePage({ broker: { metainfo: () => ({ id: 'IBKR' }) } }) });
    await assert.rejects(() => t.actions.start(begin), e => /券商/.test(explain(e).error));
    assert.equal(t.page.sent.length, 0);
    assert.doesNotMatch(explain(new Error('unlisted 913.5 on 2099-01-01')).error, /\d/);
  });
});

describe('replay panel: review regressions', () => {
  it('never saves an old screen onto the next question', async () => {
    const t = setup();
    await t.actions.start(begin);
    const old = await ids();
    let release, entered;
    const inside = new Promise(r => { entered = r; });
    const wait = new Promise(r => { release = r; });
    const slow = createActions(ctx, { pin() {}, unpin() {}, disconnect: async () => {},
      tabs: { list: async () => { entered(); await wait; return { tabs: [{ index: 0, chart_id: DRILL_LAYOUT_ID }] }; }, switchTab: async () => ({ chart_id: DRILL_LAYOUT_ID, tab_id: 'T1' }) },
      drillDeps: { evaluate: t.page.evaluate, getReplayApi: async () => {}, protectionRoot: join(dir, 'state') } });
    const late = slow.finish({ ...old, decision: 'OLD' });
    await inside;
    await t.actions.finish(old);
    await t.actions.start({ ...begin, fresh: false });
    release();
    await assert.rejects(() => late, e => /過期/.test(explain(e).error));
    assert.deepEqual(records().map(r => r.question.id), ['Q01']);
  });

  it('keeps every record when the file ends without a newline or mid-line', async () => {
    const t = setup();
    await t.actions.start(begin);
    await t.actions.finish(await ids());
    const path = join(ctx.dir, 'log.jsonl');
    for (const cut of [text => text.trimEnd(), text => `${text}{"torn":`]) {
      const count = (await view(ctx)).finished_count;
      writeFileSync(path, cut(readFileSync(path, 'utf8')));
      await t.actions.start({ ...begin, mode: count === 1 ? 'next' : 'again' });
      await t.actions.finish(await ids());
      assert.equal((await view(ctx)).finished_count, 2);
      await t.actions.again({ attempt_id: (await view(ctx)).result.attempt_id, again: true });
    }
    assert.equal(readFileSync(path, 'utf8').split('\n').filter(l => l.startsWith('{"attempt_id"')).length, 3);
  });

  it('shows the saved result even when the window file could not be written', async () => {
    const t = setup();
    await t.actions.start(begin);
    mkdirSync(join(ctx.dir, 'panel.json.tmp'));
    await t.actions.finish(await ids());
    const v = await view(ctx);
    assert.deepEqual([v.screen, v.result.id, v.done], ['result', 'Q01', 1]);
  });

  it('values an open position at the bar shown when saving, not at the last stop', async () => {
    const t = setup({ page: makePage({ ranges: { 1: { high: 118, low: 99, close: 118 } } }) });
    await t.actions.start(begin);
    t.page.report.filledOrders = [{ id: 'b1', b: true, q: 2, p: 100, utm: t.page.bar().v[0] * 1000 }];
    t.page.report.position = { qty: 2, price: 100 };
    await t.page.window.TradingViewApi._replayApi.doJump('session_end');
    await t.actions.finish(await ids());
    const { result } = await view(ctx);
    assert.deepEqual([result.mine.r, result.mine.estimated, result.days], [1.8, true, 1]);
  });

  it('does not call an account or an answer with missing fields a result', async () => {
    writeFileSync(join(ctx.bank, 'answers.json'), JSON.stringify({ answers: [{ id: 'Q01', symbol: 'ABC', pick_date: dateOf(SELECT), triggered: true }] }));
    const t = setup();
    await t.actions.start(begin);
    t.page.report = { position: { qty: 2, price: 100 } };
    await t.actions.finish(await ids());
    const { result } = await view(ctx);
    assert.match(result.mine.text, /看不出來/);
    assert.deepEqual(result.rule, { available: false });
  });

  it('lists the fills in time order', () => {
    const at = Date.parse('2025-03-03T15:00:00Z');
    const record = { account_complete: true, question: { pivot: 110, stop: 90 }, stops: [],
      filled_orders: [{ b: false, q: 1, p: 89, utm: at + 60000 }, { b: true, q: 1, p: 111, utm: at }] };
    assert.deepEqual(processList(record).map(x => x.label), ['選股日的決定', '等突破才買']);
    assert.deepEqual(fillList(record).rows.map(f => [f.date, f.side, f.qty, f.price]), [['2025-03-03', '買', '1', '111'], ['2025-03-03', '賣', '1', '89']]);
    assert.equal(fillList({ ...record, filled_orders: [] }).text, '沒有成交');
    assert.equal(fillList({ ...record, filled_orders: [], account_complete: false }).text, '看不出來');
  });

  it('gives no R when any fill lacks a part, and never shows null, NaN or undefined', async () => {
    const t = setup();
    await t.actions.start(begin);
    const time = t.page.bar().v[0];
    t.page.report.filledOrders = [{ id: 'b1', b: true, q: 2, p: 100, utm: (time - 900) * 1000 }, { id: 's1', b: false, q: 2, utm: time * 1000 }];
    t.page.report.position = { qty: 0, price: null };
    await t.actions.finish(await ids());
    const { result } = await view(ctx);
    assert.match(result.mine.text, /^看不出來/);
    assert.deepEqual([result.fills.rows[1].price, result.mine.r], ['看不出來', undefined]);
    assert.doesNotMatch(JSON.stringify([result.mine, result.fills, result.process]), /null|NaN|undefined/);
    const good = { b: true, q: 1, p: 100, utm: 1e12 };
    for (const bad of [{ b: undefined }, { q: 0 }, { q: NaN }, { p: null }, { p: -1 }, { utm: undefined }]) {
      const record = { account_complete: true, question: { pivot: 110, stop: 90 }, stops: [], filled_orders: [{ ...good, ...bad }] };
      assert.match(userResult(record, null).text, /看不出來/);
      assert.doesNotMatch(JSON.stringify([fillList(record), processList(record)]), /null|NaN|undefined/);
    }
  });

  it('counts a buy after the pivot stop as waiting, even filled below the pivot', async () => {
    // The real case: the pivot bar's high is the pivot, it closes just below, and the user buys then.
    const t = setup({ page: makePage({ ranges: { 2: { high: 110, low: 99, close: 100 } } }) });
    await t.actions.start(begin);
    await t.actions.next({ ...await ids(), decision: '突破樞紐才買' });
    assert.ok((await view(ctx)).active.events.some(e => e.type === 'pivot'));
    t.page.report.filledOrders = [{ id: 'b1', b: true, q: 1, p: 109.95, utm: t.page.bar().v[0] * 1000 }];
    t.page.report.position = { qty: 1, price: 109.95 };
    await t.actions.next({ ...await ids(), decision: '已經買了' });
    await t.actions.finish(await ids());
    const { result } = await view(ctx);
    assert.equal(result.process[1].value, '有（碰到樞紐後才買）');
  });

  const at = 1_700_000_000;
  const waitedOf = stops => processList({ account_complete: true, question: { pivot: 110, stop: 90 }, stops,
    filled_orders: [{ b: true, q: 1, p: 111, utm: (at + 900) * 1000 }] })[1].value;
  const stop = (n, ...events) => ({ stop: n, time: at + n * 900, events, position: null });
  const pivot = { type: 'pivot', bar_time: at + 900 };
  const fill = { type: 'fill', side: 'buy' };

  it('says no for a buy that showed up before the pivot stop, or with no pivot stop', () => {
    assert.match(waitedOf([stop(0), stop(1, fill), stop(2, pivot)]), /^沒有（/);
    assert.match(waitedOf([stop(0), stop(1, fill)]), /^沒有（/);
  });

  it('says yes for a buy that showed up after the pivot stop', () => {
    assert.match(waitedOf([stop(0), stop(1, pivot), stop(2, fill)]), /^有/);
  });

  it('cannot tell when the buy and the pivot were found at the same stop', () => {
    assert.equal(waitedOf([stop(0), stop(1, pivot, fill)]), '看不出來');
    assert.equal(waitedOf([]), '看不出來');
  });

  it('keeps practising marked questions on "next"', async () => {
    const t = setup();
    for (const fresh of [true, false]) {
      await t.actions.start({ ...begin, fresh });
      await t.actions.finish(await ids());
      await t.actions.again({ attempt_id: (await view(ctx)).result.attempt_id, again: true });
    }
    await t.actions.start({ ...begin, mode: 'again' });
    await t.actions.finish(await ids());
    assert.equal((await view(ctx)).again_left, true);
    await t.actions.start({ mode: 'next', fresh: false });
    assert.equal((await view(ctx)).active.id, 'Q02');
  });

  it('switches autoplay off only after the broker check', async () => {
    const t = setup();
    await t.actions.start(begin);
    t.page.autoplay = true;
    const api = t.page.window.TradingViewApi._replayApi;
    const facade = api.activeReplayStrategyFacade;
    api.activeReplayStrategyFacade = () => { t.page.broker = { metainfo: () => ({ id: 'IBKR' }) }; return facade(); };
    await assert.rejects(async () => t.actions.next({ ...await ids(), decision: '先觀察' }), e => /券商/.test(explain(e).error));
    assert.equal(t.page.autoplay, true);
  });

  it('clicks the practice tab by identity when the tab bar was reordered, or nothing', async () => {
    // Runs in a child so that the real tab code talks to a fake CDP port.
    const practice = { key: 'practice-key', active: false, layout: 'Drill', symbol: 'ABC' };
    const other = { key: 'other-key', active: false, layout: 'Other', symbol: 'XYZ' };
    let lists = 0;
    const clicked = [];
    const fake = await startFakeCdp({
      targets: [{ id: 'other', url: 'https://www.tradingview.com/chart/other/' },
        { id: 'practice', url: `https://www.tradingview.com/chart/${DRILL_LAYOUT_ID}/` }, { id: 'shell', url: 'file:///fake/window/index.html' }],
      respond: (expression, target) => {
        if (target === 'other') return { layout: other.layout, symbol: other.symbol };
        if (target === 'practice') return { layout: practice.layout, symbol: practice.symbol };
        if (expression.startsWith('!!document.querySelector')) return true;
        if (expression.includes('Array.prototype.map.call')) return ++lists === 1 ? [other, practice] : [practice, other];
        if (expression.includes('el.click()')) { clicked.push(expression.match(/getElementById\("([^"]+)"\)/)?.[1]); return true; }
        return true;
      },
    });
    try {
      const code = `import { createActions } from './src/panel/actions.js';
        await createActions(${JSON.stringify(ctx)}, { drill: { DRILL_LAYOUT_ID: '${DRILL_LAYOUT_ID}', start: async () => { process.exit(0); } } }).start({ fresh: true });`;
      const child = spawn(process.execPath, ['--input-type=module', '-e', code], { env: { ...process.env, TV_CDP_PORT: String(fake.port) }, stdio: 'ignore' });
      await new Promise(r => child.on('exit', r));
      assert.deepEqual(clicked, ['practice-key']);
    } finally { await fake.close(); }
  });
});

// fetch() does not let a Host header be set.
const call = (port, path, { method = 'GET', headers = {}, body } = {}) => new Promise((resolve, reject) => {
  const req = request({ host: '127.0.0.1', port, path, method, headers }, res => {
    let text = '';
    res.on('data', c => { text += c; });
    res.on('end', () => resolve({ status: res.statusCode, text, headers: res.headers }));
  });
  req.on('error', reject);
  req.end(body);
});

describe('replay panel: server', () => {
  it('refuses a wrong Host, Origin or token, and runs one action at a time', async () => {
    let release, runs = 0;
    const actions = { view: async () => ({}), next: () => { runs++; return new Promise(r => { release = r; }); } };
    const { server, port, token } = await startPanel({ port: 0, ...ctx, actions });
    try {
      const good = { host: `127.0.0.1:${port}`, origin: `http://127.0.0.1:${port}`, 'x-panel-token': token };
      const post = headers => call(port, '/api/next', { method: 'POST', headers, body: '{}' });
      for (const headers of [{ ...good, host: 'evil.example' }, { ...good, origin: 'http://evil.example' }, { ...good, origin: undefined },
        { ...good, 'x-panel-token': 'nope' }, { ...good, 'x-panel-token': undefined }]) {
        const clear = Object.fromEntries(Object.entries(headers).filter(([, v]) => v !== undefined));
        assert.equal((await post(clear)).status, 403);
      }
      assert.equal((await call(port, '/', { headers: { host: 'evil.example' } })).status, 403);
      assert.equal((await call(port, '/api/state', { headers: { host: good.host } })).status, 403);
      assert.equal((await call(port, '/api/next', { headers: good })).status, 404);
      assert.equal(runs, 0);

      const page = await call(port, '/', { headers: { host: good.host } });
      assert.ok(page.text.includes(token));
      assert.match(page.headers['content-security-policy'], /frame-ancestors 'none'/);
      assert.equal(page.headers['access-control-allow-origin'], undefined);

      const first = post(good);
      while (!runs) await new Promise(r => setTimeout(r, 5));
      assert.equal((await post(good)).status, 409);
      release();
      assert.equal((await first).status, 200);
      assert.equal(runs, 1);

      const opened = [];
      const second = await runPanel({ port, open: true, ...ctx }, url => opened.push(url));
      assert.equal(second.already_running, true);
      assert.deepEqual(opened, [`http://127.0.0.1:${port}/`]);
    } finally { server.close(); }
  });

  it('sends nothing secret over HTTP while a question is open', async () => {
    const t = setup();
    const { server, port, token } = await startPanel({ port: 0, ...ctx, actions: t.actions });
    try {
      const headers = { host: `127.0.0.1:${port}`, origin: `http://127.0.0.1:${port}`, 'x-panel-token': token };
      const started = await call(port, '/api/start', { method: 'POST', headers, body: JSON.stringify(begin) });
      assert.equal(started.status, 200);
      for (const s of SECRET) assert.ok(!started.text.includes(s));
      const bad = await call(port, '/api/again', { method: 'POST', headers, body: JSON.stringify({ attempt_id: JSON.parse(started.text).state.active.attempt_id, again: true }) });
      assert.equal(bad.status, 400);
      for (const s of SECRET) assert.ok(!bad.text.includes(s));
    } finally { server.close(); }
  });
});

describe('replay panel: window', () => {
  it('uses Chrome, else Edge, else the default browser', () => {
    for (const [installed, expected] of [[['Google Chrome', 'Microsoft Edge'], ['Google Chrome']],
      [['Microsoft Edge'], ['Google Chrome', 'Microsoft Edge']], [[], ['Google Chrome', 'Microsoft Edge', 'default']]]) {
      const tried = [];
      openWindow('http://127.0.0.1:1/', (cmd, args) => {
        const app = args[0] === '-na' ? args[1] : 'default';
        tried.push(app);
        return { status: app === 'default' || installed.includes(app) ? 0 : 1 };
      });
      assert.deepEqual(tried, expected);
    }
  });
});

describe('replay panel: your R', () => {
  const T = 1_700_000_000;
  const record = (fills, extra = {}) => ({ account_complete: true, last_day: '2025-01-09', question: { stop: 45, price_factor: 0.5 }, filled_orders: fills, ...extra });
  const buy = (q, p, at = T) => ({ b: true, q, p, utm: at * 1000 });
  const sell = (q, p, at = T + 900) => ({ b: false, q, p, utm: at * 1000 });
  const bar = { time: T + 9000, close: 60 };

  it('uses the average fill, weights partial exits and marks an open position as estimated', () => {
    // Average 50, stop 45: 1R = 5.
    assert.equal(userResult(record([buy(5, 49), buy(5, 51), sell(5, 60), sell(5, 55)]), null).r, 1.5);
    const open = userResult(record([buy(10, 50), sell(5, 55)]), bar);
    assert.deepEqual([open.r, open.estimated], [1.5, true]);
    assert.equal(userResult(record([buy(1, 50), sell(1, 55), buy(1, 55, T + 1800), sell(1, 50, T + 2700)]), null).r, 0.5);
    assert.equal(userResult(record([]), bar).text, '沒有進場');
  });

  it('says it cannot tell instead of guessing', () => {
    for (const [fills, last, extra] of [
      [[buy(1, 50)], null], [[buy(1, 50, T + 99999)], bar], [[buy(1, 44), sell(1, 50)], null],
      [[sell(1, 50)], bar], [[buy(1, 50), sell(1, 60)], null, { account_complete: false }],
    ]) assert.match(userResult(record(fills, extra), last).text, /看不出來/);
    assert.equal(trips([buy(2, 50), sell(1, 51)]).open.held, 1);
  });
});
