/**
 * Alert tools and the test-run CDP guard. Nothing here reaches TradingView: the page JS runs in a
 * vm with a fake window / XMLHttpRequest / fetch, and child processes aim at an unresolvable host.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { execFileSync } from 'node:child_process';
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
function page({ listResponse = { s: 'ok', r: RAW }, fetchError, chartSymbol = 'NYSE:IBM' } = {}) {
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
    fetch: async () => { if (fetchError) throw new Error(fetchError); return { json: async () => listResponse }; },
  };
  const evaluate = async (js) => structuredClone(await vm.runInNewContext(js, context));
  const search = async ({ query }) => ({ results: [
    { symbol: 'AAPL', exchange: 'NASDAQ' },
    { symbol: 'SPY', exchange: 'NYSE Arca', exchange_ids: ['AMEX', 'NYSE Arca'] },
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
    for (const symbol of ['AAPL', '', 'NASDAQ:', 'A:B:C', 'NASDAQ:AA PL', 'NYSE:AAPL', 'NASDAQ:ZZZZ']) {
      const p = page();
      await assert.rejects(() => create({ price: 1, symbol, _deps: p._deps }), /symbol/i, symbol);
      assert.equal(p.posts.length, 0);
    }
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
    const out = await list({ _deps: { evaluateAsync: async () => undefined } });
    assert.equal(out.success, false);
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
  it('delete_all with the right count deletes exactly the listed alerts', async () => {
    const p = page();
    const out = await deleteAlerts({ delete_all: true, expected_count: 3, alert_id: 99, _deps: p._deps });
    assert.equal(out.success, true);
    assert.deepEqual(p.posts[0].body.payload.alert_ids, [1, 2, 3]);
  });

  it('delete_all deletes nothing without the right count or a readable list', async () => {
    for (const [opts, expected_count, error] of [
      [{}, undefined, /3 alerts now/], [{}, 2, /3 alerts now/], [{}, 4, /3 alerts now/], [{ fetchError: 'offline' }, 3, /offline/],
    ]) {
      const p = page(opts);
      const out = await deleteAlerts({ delete_all: true, expected_count, _deps: p._deps });
      assert.equal(out.success, false);
      assert.match(out.error, error);
      assert.equal(p.posts.length, 0);
    }
  });

  it('delete by id needs no count and does not list', async () => {
    const p = page({ fetchError: 'offline' });
    const out = await deleteAlerts({ alert_id: 7, _deps: p._deps });
    assert.equal(out.success, true);
    assert.deepEqual(p.posts[0].body.payload.alert_ids, [7]);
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
