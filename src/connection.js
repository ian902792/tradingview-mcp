import CDP from 'chrome-remote-interface';

let client = null;
let targetInfo = null;
// Overridable via TV_CDP_HOST/TV_CDP_PORT (or CDP_HOST/CDP_PORT) env vars.
// Default is 127.0.0.1, not localhost: on some Windows machines localhost
// resolves to ::1 first, and Electron's --remote-debugging-port only listens on IPv4.
export const CDP_HOST = process.env.TV_CDP_HOST || process.env.CDP_HOST || '127.0.0.1';
export const CDP_PORT = Number(process.env.TV_CDP_PORT || process.env.CDP_PORT) || 9222;
// 3 retries, not 5: every attempt is now individually bounded (see timeouts
// below), and callers should get a clear failure in seconds, not ~a minute.
// Under `node --test` (NODE_TEST_CONTEXT is inherited by child processes) no CDP connection is
// made unless TV_ALLOW_LIVE_TEST=1: a test once reached the real TradingView and deleted alerts.
// The one exception is a local fake server: loopback host and a port other than 9222/9223,
// which therefore must have been set explicitly (9222 is the default).
export function assertCdpAllowed(port = CDP_PORT, host = CDP_HOST, env = process.env) {
  if (!env.NODE_TEST_CONTEXT || env.TV_ALLOW_LIVE_TEST === '1') return;
  if (['127.0.0.1', 'localhost', '::1'].includes(host) && Number(port) !== 9222 && Number(port) !== 9223) return;
  throw new Error(`CDP connection to ${host}:${port} refused: running under node --test without TV_ALLOW_LIVE_TEST=1, `
    + 'so tests cannot touch a real TradingView.');
}
const MAX_RETRIES = 3;
const BASE_DELAY = 500;

// Hard deadlines on every CDP interaction. TradingView's debug port keeps
// answering HTTP even when its renderers have crashed or been frozen by
// macOS, so an unbounded Runtime.evaluate can block forever and wedge the
// whole MCP session. Nothing in this file may await a CDP promise bare.
const EVAL_TIMEOUT = 15000;
const CONNECT_TIMEOUT = 5000;
const PROBE_TIMEOUT = 2500;
const HTTP_TIMEOUT = 3000;

export function withTimeout(promise, ms, label) {
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(
      `${label} timed out after ${ms}ms — TradingView is not responding. ` +
      `Its renderer may have crashed or been suspended by macOS; ` +
      `restart TradingView Desktop (tv_launch) and retry.`
    )), ms);
  });
  return Promise.race([promise, deadline]).finally(() => clearTimeout(timer));
}

// Known direct API paths discovered via live probing (see PROBE_RESULTS.md)
const KNOWN_PATHS = {
  chartApi: 'window.TradingViewApi._activeChartWidgetWV.value()',
  chartWidgetCollection: 'window.TradingViewApi._chartWidgetCollection',
  bottomWidgetBar: 'window.TradingView.bottomWidgetBar',
  replayApi: 'window.TradingViewApi._replayApi',
  alertService: 'window.TradingViewApi._alertService',
  chartApiInstance: 'window.ChartApiInstance',
  mainSeriesBars: 'window.TradingViewApi._activeChartWidgetWV.value()._chartWidget.model().mainSeries().bars()',
  // Phase 1: Strategy data — model().dataSources() → find strategy → .performance().value(), .ordersData(), .reportData()
  strategyStudy: 'chart._chartWidget.model().model().dataSources()',
  // Phase 2: Layouts — getSavedCharts(cb), loadChartFromServer(id)
  layoutManager: 'window.TradingViewApi.getSavedCharts',
  // Phase 5: Symbol search — searchSymbols(query) returns Promise
  symbolSearchApi: 'window.TradingViewApi.searchSymbols',
  // Phase 6: Pine scripts — REST API at pine-facade.tradingview.com/pine-facade/list/?filter=saved
  pineFacadeApi: 'https://pine-facade.tradingview.com/pine-facade',
};

export { KNOWN_PATHS };

/**
 * Sanitize a string for safe interpolation into JavaScript code evaluated via CDP.
 * Uses JSON.stringify to produce a properly escaped JS string literal (with quotes).
 * Prevents injection via quotes, backticks, template literals, or control chars.
 */
export function safeString(str) {
  return JSON.stringify(String(str));
}

/**
 * Validate that a value is a finite number. Throws if NaN, Infinity, or non-numeric.
 * Prevents corrupt values from reaching TradingView APIs that persist to cloud state.
 */
export function requireFinite(value, name) {
  // Number() is a conversion, not a check. Number('') and Number([]) are 0,
  // Number([5]) is 5, Number(true) is 1 — so an empty string, an array or a
  // boolean becomes a valid-looking number instead of an error, while 'abc'
  // and undefined are rejected. Callers use the returned value, so the result
  // is a silently wrong coordinate rather than a failure: an alert created at
  // price 0 instead of a complaint about the price.
  //
  // null is left coercing to 0 on purpose. tests/sanitization.test.js pins
  // that, so it is a deliberate choice rather than an oversight.
  if (value === null) return 0;
  const n =
    typeof value === 'number'
      ? value
      : typeof value === 'string' && value.trim() !== ''
        ? Number(value)
        : NaN;
  if (!Number.isFinite(n)) throw new Error(`${name} must be a finite number, got: ${value}`);
  return n;
}

// While a chart-bound tool runs, the layout guard pins the tab it checked. The shared connection
// may then only (re)connect to that target: a reconnect after a slow ping or a timed-out evaluate
// must never land on whatever tab happens to be active, and fails instead.
let pinned = null;
export function pinTarget(id) {
  if (!id) throw new Error('pinTarget: a target id is required');
  pinned = id;
}
export function unpinTarget() { pinned = null; }
export function pinnedTarget() { return pinned; }

export async function getClient() {
  if (client && pinned && targetInfo?.id !== pinned) {
    throw new Error(`TARGET_PINNED: the connection is attached to ${targetInfo?.id}, not the checked tab ${pinned}; nothing was done.`);
  }
  if (client) {
    try {
      // Quick liveness check
      await withTimeout(
        client.Runtime.evaluate({ expression: '1', returnByValue: true }),
        PROBE_TIMEOUT, 'Liveness check'
      );
      return await checked(client);
    } catch (err) {
      if (err.message.startsWith('ACTIVE_TAB_UNIDENTIFIED')) throw err;
      try { await client.close(); } catch {}
      client = null;
      targetInfo = null;
    }
  }
  await connect(pinned);
  return checked(client);
}

// Checked once per page: after our own write the tab bar lags behind the page, so checking again
// would refuse a change that already happened. A reconnect to another page is checked again.
let identifiedTarget = null;
async function checked(c) {
  if (identifiedRequired && !pinned && targetInfo?.id !== identifiedTarget) {
    await assertActiveTabIdentified();
    identifiedTarget = targetInfo?.id;
  }
  return c;
}

// Which TradingView tab is the user looking at? TradingView Desktop draws its
// tab bar in a shell window (window/index.html); the active tab is
// `.tabs-container .tab.active`, labelled with its layout name and symbol.
// document.visibilityState can't be used: once a tab has been shown it keeps
// reporting 'visible' after the user moves to another tab.
// Layout name of a tab-bar entry, or null. The tab bar draws it after a separator ("/ name");
// the chart page reports the bare name. Every reader of .layout-name uses this.
export const TAB_LAYOUT_NAME_JS = `function(el) {
  var n = el.querySelector('.layout-name');
  return (n && n.textContent.trim().replace(/^\\/ /, '')) || null;
}`;
const ACTIVE_TAB_JS = `(function() {
  var a = document.querySelector('.tabs-container .tab.active');
  if (!a) return null;
  var layoutName = ${TAB_LAYOUT_NAME_JS};
  var read = function(t) {
    var s = t.querySelector('.symbol');
    return { layout: layoutName(t), symbol: (s && s.textContent.trim()) || null };
  };
  var me = read(a);
  // A chart tab has a symbol or a layout name; one of the two may be missing.
  var charts = Array.prototype.filter.call(document.querySelectorAll('.tabs-container .tab'),
    function(t) { return !!t.querySelector('.symbol, .layout-name'); });
  // Other chart tabs the tab bar cannot tell apart from the active one (a missing part matches).
  var same = function(x, y) { return !x || !y || x === y; };
  var twins = charts.filter(function(t) {
    if (t === a) return false;
    var o = read(t);
    return same(me.layout, o.layout) && same(me.symbol, o.symbol);
  }).length;
  return { id: a.id, layout: me.layout, symbol: me.symbol, chart_tabs: charts.length, twins: twins };
})()`;
export const PAGE_TAB_JS = `(function() {
  try {
    var api = window.TradingViewApi;
    return { layout: api.layoutName ? api.layoutName() : null, symbol: api._activeChartWidgetWV.value().symbol() };
  } catch (e) { return null; }
})()`;

let shell = null; // cached CDP client on the shell window

async function evalOn(c, expression, label) {
  const r = await withTimeout(c.Runtime.evaluate({ expression, returnByValue: true }), PROBE_TIMEOUT, label);
  return r?.result?.value ?? null;
}

/** Active tab in TradingView Desktop's tab bar, or null (no tab bar / not Desktop). */
export async function getActiveShellTab() {
  assertCdpAllowed();
  if (shell) {
    try { return await evalOn(shell, ACTIVE_TAB_JS, 'Shell probe'); }
    catch { try { await shell.close(); } catch {} shell = null; }
  }
  const resp = await fetch(`http://${CDP_HOST}:${CDP_PORT}/json/list`, { signal: AbortSignal.timeout(HTTP_TIMEOUT) });
  const targets = await resp.json();
  for (const t of targets.filter(t => t.type === 'page' && /\/window\/index\.html/i.test(t.url || ''))) {
    let c = null;
    try {
      c = await withTimeout(CDP({ host: CDP_HOST, port: CDP_PORT, target: t.id }), CONNECT_TIMEOUT, 'Shell attach');
      const v = await evalOn(c, ACTIVE_TAB_JS, 'Shell probe');
      if (v) { shell = c; return v; }
      await c.close();
    } catch { if (c) { try { await c.close(); } catch {} } }
  }
  return null;
}

const bareSymbol = (s) => String(s || '').split(':').pop().toUpperCase();

// 2 = same layout name and symbol, 1 = same layout name, 0 = different tab. While the tab bar
// shows no layout name (right after start, unnamed layouts), the symbol alone scores 1.
export function tabMatch(active, page) {
  if (!active || !page) return 0;
  const sameSymbol = !!active.symbol && bareSymbol(active.symbol) === bareSymbol(page.symbol);
  if (!active.layout) return sameSymbol ? 1 : 0;
  if (page.layout !== active.layout) return 0;
  return sameSymbol || !active.symbol ? 2 : 1;
}

/** The one page that is the active tab, or null when none or more than one could be. */
export function identifyActivePage(active, pages) {
  const bare = bareSymbol(active.symbol);
  const byName = active.layout ? pages.filter(p => p.layout === active.layout) : pages;
  const bySymbol = active.symbol ? byName.filter(p => bareSymbol(p.symbol) === bare) : byName;
  if (bySymbol.length === 1) return bySymbol[0];
  return active.layout && bySymbol.length === 0 && byName.length === 1 ? byName[0] : null;
}

/**
 * Refuses when TradingView shows a chart tab as active but the connection is not provably on that
 * tab: connect() then only has a fallback page, which is fine for reading but not for changing.
 * With more than one chart tab it takes: a layout name or symbol on the active tab, no other tab
 * with the same ones, and exactly one readable page matching them. Other tabs need not be loaded.
 * Nothing to check when the tab bar cannot be read or shows at most one chart tab.
 */
export async function assertActiveTabIdentified() {
  const active = await getActiveShellTab().catch(() => null);
  if (!active || active.chart_tabs <= 1) return;
  const hits = [];
  if ((active.layout || active.symbol) && !active.twins) {
    for (const t of (await findChartTargets()).filter(t => /tradingview\.com\/chart/i.test(t.url))) {
      let c = null, page = null;
      try {
        c = await withTimeout(CDP({ host: CDP_HOST, port: CDP_PORT, target: t.id }), CONNECT_TIMEOUT, 'CDP attach');
        page = await evalOn(c, PAGE_TAB_JS, 'Tab probe');
      } catch { /* not readable, so not a match */ }
      finally { try { await c?.close(); } catch { /* already gone */ } }
      if (page && (!active.layout || page.layout === active.layout)
        && (!active.symbol || bareSymbol(page.symbol) === bareSymbol(active.symbol))) hits.push({ id: t.id, ...page });
    }
  }
  const hit = hits.length === 1 ? hits[0] : null;
  if (!hit || hit.id !== targetInfo?.id) {
    throw new Error(`ACTIVE_TAB_UNIDENTIFIED: TradingView shows "${active.layout || '(unnamed)'}"${active.symbol ? ` (${active.symbol})` : ''} as the active tab, ` +
      `but ${hit ? 'another tab is attached' : 'no single chart page provably matches it (not loaded or readable yet, or two tabs share the name and symbol)'}. Nothing was changed.`);
  }
}

// The CLI sets this before a command that changes a chart; the page is then checked before the write.
let identifiedRequired = false;
export function requireIdentifiedTab() { identifiedRequired = true; }

async function adopt(c, target) {
  await withTimeout(
    Promise.all([c.Runtime.enable(), c.Page.enable(), c.DOM.enable()]),
    CONNECT_TIMEOUT, 'CDP domain enable'
  );
  targetInfo = target;
  client = c;
  return client;
}

/**
 * Re-attach to the user's active tab if they've switched tabs since the last
 * call. Called once at the start of each MCP tool call (see server.js), not
 * per evaluate(), so a multi-step tool never straddles two tabs.
 */
export async function followActiveTab() {
  if (pinned) return; // a chart-bound tool is running on the checked tab
  if (!client) return; // the first connect() already picks the active tab
  let active, page;
  try { active = await getActiveShellTab(); } catch { return; }
  if (!active || (!active.layout && !active.symbol)) return;
  try { page = await evalOn(client, PAGE_TAB_JS, 'Tab probe'); } catch { return; } // getClient() handles dead clients
  if (tabMatch(active, page) >= (active.layout ? 2 : 1)) return;
  try { await client.close(); } catch {}
  client = null;
  targetInfo = null;
  await connect();
}

export async function connect(targetId = null) {
  assertCdpAllowed();
  if (pinned && targetId !== pinned) {
    throw new Error(`TARGET_PINNED: only the checked tab ${pinned} may be used while a chart-bound tool runs; nothing was done.`);
  }
  let lastError;
  for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
    try {
      const candidates = targetId
        ? [await findTargetById(targetId)].filter(Boolean)
        : await findChartTargets();
      if (candidates.length === 0) {
        throw new Error(targetId
          ? `CDP target ${targetId} not found — is the tab still open?`
          : `No TradingView chart target found at ${CDP_HOST}:${CDP_PORT}. Is TradingView open with a chart? `
            + 'The port may belong to another browser; set TV_CDP_PORT. '
            + `(在 ${CDP_HOST}:${CDP_PORT} 找不到 TradingView 圖表頁，可能連到別的瀏覽器，用 TV_CDP_PORT 指定)`);
      }
      // Attach to the first candidate whose renderer actually answers.
      // A crashed/frozen renderer still shows up in /json/list, so a URL
      // match alone is not proof the page can execute anything. Without an
      // explicit target, prefer the tab that's active in TradingView's tab
      // bar; otherwise the first responsive one.
      const active = (!targetId && candidates.length > 1) ? await getActiveShellTab().catch(() => null) : null;
      let best = null; // { c, target, score }
      for (const target of candidates) {
        let c = null;
        try {
          c = await withTimeout(
            CDP({ host: CDP_HOST, port: CDP_PORT, target: target.id }),
            CONNECT_TIMEOUT, 'CDP attach'
          );
          await withTimeout(
            c.Runtime.evaluate({ expression: '1', returnByValue: true }),
            PROBE_TIMEOUT, 'Renderer probe'
          );
          if (!active) return await adopt(c, target);
          const score = tabMatch(active, await evalOn(c, PAGE_TAB_JS, 'Tab probe'));
          if (score === 2) {
            if (best) { try { await best.c.close(); } catch {} }
            return await adopt(c, target);
          }
          if (!best || score > best.score) {
            if (best) { try { await best.c.close(); } catch {} }
            best = { c, target, score };
          } else {
            await c.close();
          }
          c = null;
        } catch (err) {
          lastError = err;
          if (c) { try { await c.close(); } catch {} }
        }
      }
      if (best) {
        try { return await adopt(best.c, best.target); }
        catch (err) { lastError = err; try { await best.c.close(); } catch {} }
      }
      throw new Error(
        `Found ${candidates.length} TradingView target(s) but none responded — ` +
        `renderers appear crashed or suspended. ${lastError?.message ?? ''}`
      );
    } catch (err) {
      lastError = err;
      const delay = Math.min(BASE_DELAY * Math.pow(2, attempt), 30000);
      await new Promise(r => setTimeout(r, delay));
    }
  }
  throw new Error(`CDP connection failed after ${MAX_RETRIES} attempts: ${lastError?.message}`);
}

/**
 * Re-attach the cached CDP client to a specific target id.
 * Used by tab_switch so subsequent reads (chart_get_state, data_get_*,
 * quote_get, screenshots) follow the activated tab instead of staying
 * glued to the target picked at first connect.
 */
export async function reconnectTo(targetId) {
  if (client) {
    try { await client.close(); } catch { /* already gone */ }
    client = null;
    targetInfo = null;
  }
  return connect(targetId);
}

async function findChartTargets() {
  assertCdpAllowed();
  const resp = await fetch(`http://${CDP_HOST}:${CDP_PORT}/json/list`,
    { signal: AbortSignal.timeout(HTTP_TIMEOUT) });
  const targets = await resp.json();
  // Only real chart pages qualify. The old fallback (/tradingview/i) also
  // matched the app's own file:// shell pages (…/TradingView.app/…), which
  // never expose window.TradingViewApi — require the tradingview.com host.
  const isPage = t => t.type === 'page' || t.type === 'webview';
  return [
    ...targets.filter(t => isPage(t) && /tradingview\.com\/chart/i.test(t.url)),
    ...targets.filter(t => isPage(t) && /https?:\/\/[^/]*tradingview\.com/i.test(t.url)
      && !/tradingview\.com\/chart/i.test(t.url)),
  ];
}

async function findTargetById(id) {
  assertCdpAllowed();
  const resp = await fetch(`http://${CDP_HOST}:${CDP_PORT}/json/list`,
    { signal: AbortSignal.timeout(HTTP_TIMEOUT) });
  const targets = await resp.json();
  return targets.find(t => t.id === id) || null;
}

export async function getTargetInfo() {
  if (!targetInfo) {
    await getClient();
  }
  return targetInfo;
}

export async function evaluate(expression, opts = {}) {
  const c = await getClient();
  const { timeoutMs, ...cdpOpts } = opts;
  let result;
  try {
    result = await withTimeout(
      c.Runtime.evaluate({
        expression,
        returnByValue: true,
        awaitPromise: cdpOpts.awaitPromise ?? false,
        ...cdpOpts,
      }),
      timeoutMs ?? EVAL_TIMEOUT, 'Runtime.evaluate'
    );
  } catch (err) {
    // Drop the cached client on timeout so the next call re-probes targets
    // instead of piling more calls onto a dead renderer.
    if (/timed out/.test(err.message)) {
      try { await c.close(); } catch {}
      client = null;
      targetInfo = null;
    }
    throw err;
  }
  if (result.exceptionDetails) {
    const msg = result.exceptionDetails.exception?.description
      || result.exceptionDetails.text
      || 'Unknown evaluation error';
    throw new Error(`JS evaluation error: ${msg}`);
  }
  return result.result?.value;
}

export async function evaluateAsync(expression) {
  return evaluate(expression, { awaitPromise: true });
}

export async function disconnect() {
  if (client) {
    try { await client.close(); } catch {}
    client = null;
    targetInfo = null;
  }
  if (shell) {
    try { await shell.close(); } catch {}
    shell = null;
  }
}

// --- Direct API path helpers ---
// Each returns the STRING expression path after verifying it exists.
// Callers use the returned string in their own evaluate() calls.

async function verifyAndReturn(path, name) {
  const exists = await evaluate(`typeof (${path}) !== 'undefined' && (${path}) !== null`);
  if (!exists) {
    throw new Error(`${name} not available at ${path}`);
  }
  return path;
}

export async function getChartApi() {
  return verifyAndReturn(KNOWN_PATHS.chartApi, 'Chart API');
}

export async function getChartCollection() {
  return verifyAndReturn(KNOWN_PATHS.chartWidgetCollection, 'Chart Widget Collection');
}

export async function getBottomBar() {
  return verifyAndReturn(KNOWN_PATHS.bottomWidgetBar, 'Bottom Widget Bar');
}

// _replayApi is empty until replayApi() has loaded it (verified on the zh-TW desktop, 2026-12).
export const LOAD_REPLAY_JS = `(async function() {
  var api = window.TradingViewApi;
  if (api && typeof api.replayApi === 'function') await api.replayApi();
  return true;
})()`;

export async function getReplayApi() {
  await evaluate(LOAD_REPLAY_JS, { awaitPromise: true });
  return verifyAndReturn(KNOWN_PATHS.replayApi, 'Replay API');
}

export async function getMainSeriesBars() {
  return verifyAndReturn(KNOWN_PATHS.mainSeriesBars, 'Main Series Bars');
}
