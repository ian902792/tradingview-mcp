/**
 * Alert tools and the test-run CDP guard. Nothing here reaches TradingView: the page JS runs in a
 * vm with a fake window / XMLHttpRequest / fetch, and child processes aim at an unresolvable host.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { z } from 'zod';
import { startFakeCdp } from './helpers/fake-cdp.js';
import { registerAlertTools } from '../src/tools/alerts.js';
import { fileURLToPath } from 'node:url';
import { create, list, deleteAlerts, filterAlerts } from '../src/core/alerts.js';
import { assertCdpAllowed } from '../src/connection.js';

const CLI = fileURLToPath(new URL('../src/cli/index.js', import.meta.url));

const RAW = [
  { alert_id: 1, symbol: '={"symbol":"NASDAQ:AAPL"}', message: 'AAPL stop', active: true },
  { alert_id: 2, symbol: '={"symbol":"NASDAQ:AAPL"}', message: 'target', active: false, last_fire_time: 'x' },
  { alert_id: 3, symbol: '={"symbol":"TWSE:2330"}', message: 'STOP 2330', active: true },
];

// Stands in for the TradingView page: runs the JS we send and records every POST.
function page({ listResponse = { s: 'ok', r: RAW }, fetchError, status = 200, chartSymbol = 'NYSE:IBM' } = {}) {
  const state = { posts: [], chartReads: 0 };
  class XMLHttpRequest {
    open(method, url) { this.url = url; }
    setRequestHeader() {}
    send(body) { state.posts.push({ url: this.url, body: JSON.parse(body) }); this.status = 200; this.responseText = '{"s":"ok","r":{"alert_id":9}}'; }
  }
  const series = { proSymbol: () => { state.chartReads++; return chartSymbol; } };
  const context = {
    XMLHttpRequest, Date, JSON,
    window: { TradingViewApi: { _activeChartWidgetWV: { value: () => ({ _chartWidget: { model: () => ({ mainSeries: () => series }) } }) } } },
    fetch: async () => { if (fetchError !== undefined) throw new Error(fetchError); return { ok: status < 300, status, json: async () => listResponse }; },
  };
  const evaluate = async (js) => structuredClone(await vm.runInNewContext(js, context));
  const search = async ({ query }) => ({ results: [
    { symbol: 'AAPL', exchange: 'NASDAQ', exchange_id: 'NASDAQ' },
    { symbol: 'SPY', exchange: 'NYSE Arca', exchange_id: 'AMEX' },
  ].filter((r) => query.endsWith(r.symbol)) });
  return { ...state, state, _deps: { evaluate, evaluateAsync: evaluate, symbolSearch: search } };
}

describe('alert create', () => {
  it('without symbol uses the chart symbol', async () => {
    const p = page();
    const out = await create({ price: 10, condition: 'crossing', _deps: p._deps });
    assert.equal(out.symbol, 'NYSE:IBM');
    assert.equal(p.posts[0].body.payload.symbol, '={"symbol":"NYSE:IBM"}');
    assert.equal(p.posts[0].body.payload.conditions[0].type, 'cross');
  });

  it('with symbol never touches the chart and sends that symbol', async () => {
    for (const [given, sent] of [['nasdaq:aapl', 'NASDAQ:AAPL'], ['AMEX:SPY', 'AMEX:SPY']]) {
      const p = page();
      const out = await create({ price: 190.5, condition: 'above', symbol: given, _deps: p._deps });
      assert.equal(p.state.chartReads, 0);
      assert.equal(out.symbol, sent);
      const { payload } = p.posts[0].body;
      assert.equal(payload.symbol, `={"symbol":"${sent}"}`);
      assert.deepEqual(payload.conditions[0].series[1], { type: 'value', value: 190.5 });
      assert.equal(payload.message, `${sent.split(':')[1]} above 190.5`);
    }
  });

  it('refuses a malformed or unknown symbol without sending', async () => {
    for (const symbol of ['AAPL', '', 'NASDAQ:', 'A:B:C', 'NASDAQ:AA PL', 'NYSE:AAPL', 'NYSEARCA:SPY', 'NASDAQ:ZZZZ']) {
      const p = page();
      await assert.rejects(() => create({ price: 1, symbol, _deps: p._deps }), /symbol/i, symbol);
      assert.equal(p.posts.length, 0);
    }
  });

  it('matches the search result by prefix, else source_id, and by nothing else', async () => {
    const realFetch = globalThis.fetch;
    globalThis.fetch = async () => ({ ok: true, json: async () => ({ symbols: [
      { symbol: 'AAPL', prefix: 'BCBA', exchange: 'BYMA', source_id: 'BYMA' },
      { symbol: 'AAPL', exchange: 'NASDAQ', source_id: 'NASDAQ' },
    ] }) });
    try {
      for (const symbol of ['BCBA:AAPL', 'NASDAQ:AAPL']) {
        const p = page();
        delete p._deps.symbolSearch;
        assert.equal((await create({ price: 1, symbol, _deps: p._deps })).symbol, symbol);
      }
      const p = page();
      delete p._deps.symbolSearch;
      await assert.rejects(() => create({ price: 1, symbol: 'BYMA:AAPL', _deps: p._deps }), /not found/);
      assert.equal(p.posts.length, 0);
    } finally { globalThis.fetch = realFetch; }
  });

  it('defaults to crossing only when no condition is given', async () => {
    const p = page();
    assert.equal((await create({ price: 8, _deps: p._deps })).condition, 'cross');
    for (const condition of ['', '  ', null]) {
      await assert.rejects(() => create({ price: 8, condition, _deps: p._deps }), /Unknown condition/);
    }
    assert.equal(p.posts.length, 1);
  });

  it('refuses unknown conditions and prices that are not above 0', async () => {
    const p = page();
    for (const condition of ['crosses_up', 'toString']) {
      await assert.rejects(() => create({ price: 1, condition, _deps: p._deps }), /Unknown condition/);
    }
    for (const price of [null, undefined, 0, -1, NaN, Infinity, '']) {
      await assert.rejects(() => create({ price, _deps: p._deps }), /price must be/, String(price));
    }
    assert.equal(p.posts.length, 0);
  });
});

describe('alert list', () => {
  it('returns everything as before', async () => {
    const out = await list({ _deps: page()._deps });
    assert.equal(out.success, true);
    assert.equal(out.alert_count, 3);
    assert.equal(out.alerts[0].symbol, 'NASDAQ:AAPL');
    assert.ok(!('error' in out));
    assert.equal(filterAlerts(out, {}), out);
  });

  it('reports failure as success: false', async () => {
    for (const opts of [{ fetchError: 'offline' }, { listResponse: { s: 'error', errmsg: 'auth' } }, { listResponse: {} }]) {
      const out = await list({ _deps: page(opts)._deps });
      assert.equal(out.success, false);
      assert.ok(out.error);
      assert.deepEqual([out.alert_count, out.alerts], [0, []]);
      assert.equal(filterAlerts(out, { summary: true }), out);
    }
    for (const opts of [
      { status: 503 }, { status: 503, listResponse: { s: 'ok', r: [] } }, { fetchError: '' },
      { listResponse: { s: 'ok', r: {} } },
      ...[{}, null, { alert_id: 0 }, { alert_id: '2' }].map((row) => ({ listResponse: { s: 'ok', r: [RAW[0], row] } })),
    ]) {
      const out = await list({ _deps: page(opts)._deps });
      assert.equal(out.success, false, JSON.stringify(opts));
      assert.ok(out.error);
      assert.deepEqual(out.alerts, []);
    }
    for (const answer of [undefined, { alerts: [], error: '' }]) {
      const out = await list({ _deps: { evaluateAsync: async () => answer } });
      assert.equal(out.success, false);
      assert.ok(out.error);
    }
  });

  it('accepts an empty list and rows that have an id but no symbol', async () => {
    const empty = await list({ _deps: page({ listResponse: { s: 'ok', r: [] } })._deps });
    assert.deepEqual([empty.success, empty.alert_count], [true, 0]);
    const out = await list({ _deps: page({ listResponse: { s: 'ok', r: [{ alert_id: 5 }] } })._deps });
    assert.deepEqual([out.success, out.alerts[0].alert_id], [true, 5]);
  });

  it('filters and summarizes, keeping the unfiltered total', async () => {
    const all = await list({ _deps: page()._deps });
    const ids = (o) => filterAlerts(all, o).alerts.map((a) => a.alert_id);
    assert.deepEqual(ids({ symbol: 'nasdaq:aapl' }), [1, 2]);
    assert.deepEqual(ids({ symbol: '2330' }), [3]);
    assert.deepEqual(ids({ symbol: 'NYSE:AAPL' }), []);
    assert.deepEqual(ids({ active_only: true }), [1, 3]);
    assert.deepEqual(ids({ message_contains: 'stop', symbol: 'AAPL' }), [1]);
    assert.equal(filterAlerts(all, { active_only: true }).total_count, 3);
    const s = filterAlerts(all, { summary: true });
    assert.ok(!('alerts' in s));
    assert.deepEqual([s.alert_count, s.total_count, s.active_count, s.fired_count], [3, 3, 2, 1]);
    assert.deepEqual(s.by_symbol, { 'NASDAQ:AAPL': 2, 'TWSE:2330': 1 });
  });
});

describe('alert delete', () => {
  it('deletes exactly the named ids, once each, without listing', async () => {
    const p = page({ fetchError: 'offline' });
    const out = await deleteAlerts({ alert_ids: [7, 8, 7], alert_id: 8, _deps: p._deps });
    assert.deepEqual([out.success, out.deleted_count], [true, 2]);
    assert.deepEqual(p.posts[0].body.payload.alert_ids, [7, 8]);
  });

  it('refuses delete_all, with or without ids', async () => {
    for (const args of [{ delete_all: true }, { delete_all: true, alert_id: 1 }, { delete_all: true, alert_ids: [1] }, { delete_all: 'false', alert_id: 1 }]) {
      const p = page();
      const out = await deleteAlerts({ ...args, _deps: p._deps });
      assert.equal(out.success, false);
      assert.match(out.error, /by id/);
      assert.equal(p.posts.length, 0);
    }
  });

  it('refuses the whole batch if any id is not a positive integer', async () => {
    for (const args of [{}, { alert_ids: [] }, { alert_ids: 1 }, { alert_id: null },
      ...[0, -1, 1.5, '2', NaN, null, true, [2]].map((bad) => ({ alert_ids: [1, bad] }))]) {
      const p = page();
      const out = await deleteAlerts({ ...args, _deps: p._deps });
      assert.equal(out.success, false, JSON.stringify(args));
      assert.equal(p.posts.length, 0);
    }
  });

  it('MCP accepts only real ids', () => {
    let shape;
    registerAlertTools({ tool: (name, _description, params) => { if (name === 'alert_delete') shape = params; } });
    const schema = z.object(shape);
    assert.deepEqual(schema.parse({ alert_ids: [1, 2] }).alert_ids, [1, 2]);
    assert.equal(schema.parse({ alert_id: '3' }).alert_id, 3);
    for (const args of [{ alert_ids: ['1'] }, { alert_ids: '1' }, { alert_ids: 1 }, { alert_ids: [[1]] }, { alert_ids: [0] },
      { alert_ids: [1.5] }, { alert_id: true }, { alert_id: [3] }, { alert_id: '' }, { alert_id: null }]) {
      assert.equal(schema.safeParse(args).success, false, JSON.stringify(args));
    }
  });

  it('CLI takes one id or a comma-separated list, and refuses --all', async () => {
    const fake = await startFakeCdp({ respond: (js) => (js.includes('delete_alerts') ? { ok: true } : undefined) });
    const run = async (...args) => {
      const { stdout } = await promisify(execFile)(process.execPath, [CLI, 'alert', 'delete', ...args],
        { env: { ...process.env, TV_CDP_HOST: '127.0.0.1', TV_CDP_PORT: String(fake.port) }, timeout: 15000 });
      return JSON.parse(stdout);
    };
    const posted = () => fake.log.filter((e) => e.kind === 'evaluate' && e.expression.includes('delete_alerts'));
    try {
      for (const args of [['--all'], ['--all', '--id', '1'], ['--all=false', '--id', '1'], ['--id', '1,x'], ['--id', '1,,2'], ['--id'],
        ['--id', '--all', '--id', '2'], ['--id', '1,x', '--id', '2'], ['--id=1', '--id=2'], ['--id', '2', '--all'],
        ['--id', '2', '--force'], ['--id', '2', '3']]) {
        assert.equal((await run(...args)).success, false, args.join(' '));
      }
      assert.equal(posted().length, 0);
      assert.deepEqual(await run('--id', '2'), { success: true, source: 'internal_api', deleted_count: 1, alert_ids: [2] });
      assert.deepEqual((await run('--id', '3,4,3')).alert_ids, [3, 4]);
      assert.deepEqual((await run('--id=5')).alert_ids, [5]);
      assert.match(posted()[1].expression, /alert_ids: \[3,4\]/);
    } finally { await fake.close(); }
  });
});

describe('CDP guard under node --test', () => {
  const env = { NODE_TEST_CONTEXT: 'child' };

  it('refuses everything but a loopback fake on another port', () => {
    for (const [port, host] of [[9222, '127.0.0.1'], [9223, 'localhost'], ['9223', '::1'], [5000, 'example.com']]) {
      assert.throws(() => assertCdpAllowed(port, host, env), /refused.*TV_ALLOW_LIVE_TEST/);
    }
    assert.doesNotThrow(() => assertCdpAllowed(9, '127.0.0.1', env));
    assert.doesNotThrow(() => assertCdpAllowed(9223, '127.0.0.1', { ...env, TV_ALLOW_LIVE_TEST: '1' }));
    assert.doesNotThrow(() => assertCdpAllowed(9223, '127.0.0.1', {}));
  });

  // The host does not resolve, so a broken guard still could not reach a real TradingView.
  it('is inherited by CLI child processes on every connection path', () => {
    assert.ok(process.env.NODE_TEST_CONTEXT);
    const childEnv = { ...process.env, TV_CDP_HOST: 'cdp.invalid', TV_CDP_PORT: '9223' };
    delete childEnv.TV_ALLOW_LIVE_TEST;
    for (const args of [['status'], ['quote'], ['alert', 'list'], ['tab', 'list']]) {
      assert.throws(
        () => execFileSync(process.execPath, [CLI, ...args], { env: childEnv, stdio: 'pipe', timeout: 15000 }),
        (err) => /refused: running under node --test/.test(String(err.stderr) + String(err.stdout)),
        args.join(' '),
      );
    }
  });
});
