/**
 * The practice panel inside the "STL 重播練習" tab. This program holds its own connection to that
 * one page, runs the panel's buttons with actions.js, and ends when the page or TradingView goes
 * away. It asks TradingView nothing on its own: no polling.
 */
import CDP from 'chrome-remote-interface';
import { createServer, connect } from 'node:net';
import { watch } from 'node:fs';
import { readFile, writeFile, rename, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { CDP_HOST, CDP_PORT, assertCdpAllowed, withTimeout } from '../connection.js';
import { loadProtection, ROOT } from '../layout-safety.js';
import { DRILL_LAYOUT_ID } from '../core/replay-drill.js';
import { createActions, explain } from './actions.js';
import { createDispatcher, POSTS, MAX_BODY } from './dispatch.js';
import { resolveContext, loadState } from './view.js';
import { mountPanel, PANEL_CSS } from './ui.js';
import { panelClient, pageReady, watchLayout, syncLines } from './embed-page.js';

export const CONTROL_PORT = 47924;
const WORLD = 'tvrp';
const BINDING = 'tvrpSend';
const WATCHED = new Set(['state.json', 'panel.json', 'log.jsonl', 'marks.jsonl']);
const EVAL_MS = 10000;
const READY_MS = 30000;
const ACTION_WAIT_MS = 150000; // longer than one drill-next may take

const NO_TAB = '找不到「STL 重播練習」分頁：請在 TradingView 打開它。';
export class NoTabError extends Error {}

// The control port makes the program single: a second start only asks the first to show the panel.
const askRunning = port => new Promise(resolve => {
  const socket = connect(port, '127.0.0.1');
  let text = '';
  const done = value => { socket.destroy(); resolve(value); };
  socket.setTimeout(READY_MS + 15000, () => done(null));
  socket.on('connect', () => socket.write('tvrp-show\n'));
  socket.on('data', d => { text += d; });
  socket.on('end', () => done(text.startsWith('tvrp:') ? text.slice(5).trim() : null));
  socket.on('error', () => done(null));
});

const listen = (port, onShow) => new Promise((resolve, reject) => {
  const server = createServer(socket => {
    socket.on('error', () => {});
    socket.once('data', async d => {
      if (String(d) !== 'tvrp-show\n') return socket.destroy();
      socket.end(`tvrp:${await onShow()}\n`);
    });
  });
  server.once('error', reject);
  server.listen(port, '127.0.0.1', () => resolve(server));
});

async function findPage(host, port) {
  assertCdpAllowed(port, host);
  const res = await fetch(`http://${host}:${port}/json/list`, { signal: AbortSignal.timeout(3000) });
  const pages = (await res.json()).filter(t => t.type === 'page'
    && new RegExp(`tradingview\\.com/chart/${DRILL_LAYOUT_ID}(?:[/?#]|$)`, 'i').test(t.url));
  if (!pages.length) throw new NoTabError(NO_TAB);
  if (pages.length > 1) throw new NoTabError('「STL 重播練習」開了不只一個分頁，請只留一個。');
  return pages[0];
}

/**
 * Returns { already_running: true }, or { stop(), stopped } once the panel is in the page.
 * `signal` stops it, also while it is still starting.
 */
export async function runEmbed(options = {}) {
  const { controlPort = CONTROL_PORT, dir, bank, actions, host = CDP_HOST, port = CDP_PORT,
    protectionRoot = ROOT, signal, log = () => {}, retried = false } = options;
  const context = resolveContext({ dir, bank });
  const act = actions || createActions(context);
  const dispatcher = createDispatcher(act);
  const prefsPath = join(context.dir, 'embed.json');

  let cdp = null, server = null, watcher = null, debounce = null;
  let world = null; // the isolated world holding the panel, or null while there is none
  let forwarding = false; // the fast-forward pressed on the panel is running
  let stopping = null, gone = false;
  let ready;
  const started = new Promise(r => { ready = r; });
  let finished;
  const stopped = new Promise(r => { finished = r; });

  // One change to the page at a time.
  let queue = Promise.resolve();
  const serial = work => {
    const run = queue.then(work);
    queue = run.catch(e => log(explain(e).error));
    return run;
  };

  async function evaluate(expression, { contextId, ms = EVAL_MS } = {}) {
    const r = await withTimeout(cdp.Runtime.evaluate({ expression, contextId, awaitPromise: true, returnByValue: true }), ms, 'Panel page');
    if (r.exceptionDetails) throw new Error(`panel page script failed: ${r.exceptionDetails.exception?.description || r.exceptionDetails.text}`);
    return r.result?.value;
  }
  const main = (fn, ...args) => evaluate(`(${fn})(${args.map(a => JSON.stringify(a)).join(',')})`, { ms: fn === pageReady ? args[0] + 5000 : EVAL_MS });
  const inPanel = code => (world === null ? undefined : evaluate(`window.__tvrp && window.__tvrp.${code}`, { contextId: world }));

  async function layoutAllowed(ms = 0) {
    const page = await main(pageReady, ms, DRILL_LAYOUT_ID);
    const protection = await loadProtection(protectionRoot);
    return page.uid === DRILL_LAYOUT_ID && !protection.ids.has(page.uid) && !protection.patterns.some(p => p.test(page.name));
  }

  async function lines(want) {
    const protection = await loadProtection(protectionRoot);
    await main(syncLines, want, DRILL_LAYOUT_ID, { ids: [...protection.ids], patterns: protection.patterns.map(p => p.source) });
  }

  // Shows what the files say now, and the lines that go with it.
  async function sync() {
    if (world === null) return;
    let view;
    try { view = await dispatcher.state(); }
    catch (e) {
      // Unreadable files: the panel says so when it asks; no line is left behind.
      log(explain(e).error);
      return lines(null);
    }
    await inPanel(`update(${JSON.stringify(view)})`);
    const state = view.screen === 'stop' && view.active ? await loadState(context) : null;
    const want = state && state.attempt_id === view.active.attempt_id
      ? { key: state.attempt_id, symbol: state.symbol, pivot: state.pivot, stop: state.stop } : null;
    await lines(want).catch(e => log(explain(e).error));
  }

  async function unmount() {
    await inPanel('remove()');
    world = null;
  }

  // Puts the panel in the page, or takes it out when the tab shows something else.
  async function mount() {
    if (stopping) return false;
    if (!await layoutAllowed(READY_MS)) {
      await unmount();
      return false;
    }
    const { frameTree } = await cdp.Page.getFrameTree();
    const { executionContextId } = await cdp.Page.createIsolatedWorld({ frameId: frameTree.frame.id, worldName: WORLD });
    let prefs = {};
    try { prefs = JSON.parse(await readFile(prefsPath, 'utf8')); } catch { /* first time */ }
    world = executionContextId;
    await evaluate(`(${panelClient})(${JSON.stringify({ css: PANEL_CSS, prefs, binding: BINDING })}, ${mountPanel})`, { contextId: world });
    await main(watchLayout);
    await sync();
    return true;
  }

  async function savePrefs(b) {
    const n = v => (Number.isFinite(v) ? Math.round(v) : undefined);
    await mkdir(context.dir, { recursive: true });
    // Renamed into place: a read never sees half a file.
    await writeFile(`${prefsPath}.tmp`, JSON.stringify({ right: n(b?.right), top: n(b?.top), collapsed: b?.collapsed === true }));
    await rename(`${prefsPath}.tmp`, prefsPath);
  }

  async function message({ name, payload, executionContextId }) {
    if (name !== BINDING || executionContextId !== world || payload.length > MAX_BODY) return;
    let m;
    try { m = JSON.parse(payload); } catch { return; }
    const { id, n, b } = m || {};
    if (!Number.isInteger(id) || !(POSTS.has(n) || ['state', 'prefs', 'close', 'recheck'].includes(n))) return;
    const from = world;
    const reply = async result => {
      if (world === from) await inPanel(`reply(${id}, ${JSON.stringify(result)})`);
    };
    await inPanel(`ack(${id})`);
    if (n === 'recheck') return serial(async () => { if (!await layoutAllowed()) await unmount(); else await sync(); });
    if (n === 'prefs') { await savePrefs(b); return reply({ ok: true, data: {} }); }
    if (n === 'close') return stop();
    if (stopping) return reply({ ok: false, data: { error: '面板正在關閉，這次沒有做任何事。' } });
    if (POSTS.has(n) && !await layoutAllowed()) return serial(unmount);
    forwarding ||= n === 'next' && !dispatcher.running;
    const out = await dispatcher.run(n, b);
    if (n === 'next') forwarding = false;
    if (out.data.error) log(out.data.error);
    await reply({ ok: out.status === 200, data: out.data });
    if (POSTS.has(n)) await serial(sync);
  }

  // While a fast-forward runs, only the date it has reached is shown, from the state file.
  async function progress() {
    const state = await loadState(context);
    if (state?.status === 'active' && typeof state.day === 'string') await inPanel(`progress(${JSON.stringify(state.day)})`);
  }

  function stop() {
    stopping ||= (async () => {
      clearTimeout(debounce);
      watcher?.close();
      // A running action finishes (and saves what it saves) before the program goes.
      if (dispatcher.running) {
        let timer;
        await Promise.race([dispatcher.running.catch(() => {}), new Promise(r => { timer = setTimeout(r, ACTION_WAIT_MS); })]);
        clearTimeout(timer);
      }
      if (cdp && !gone) {
        await serial(async () => {
          await lines(null).catch(e => log(explain(e).error));
          await unmount();
        }).catch(e => log(explain(e).error));
        await withTimeout(cdp.close(), 3000, 'Panel close').catch(() => {});
      }
      server?.close();
      finished();
    })();
    return stopping;
  }
  const abort = () => { stop(); };

  try {
    server = await listen(controlPort, async () => {
      await started;
      if (stopping) return 'closing';
      try {
        if (await serial(mount)) return 'ok';
        // This tab shows something else now: make room, so the caller can look for the practice tab again.
        await stop();
        return 'layout';
      } catch (e) { log(explain(e).error); return 'failed'; }
    });
  } catch (e) {
    if (e.code !== 'EADDRINUSE') throw e;
    const answer = await askRunning(controlPort);
    if (answer === 'ok') return { already_running: true };
    if (answer === 'layout' && !retried) return runEmbed({ ...options, retried: true });
    throw new Error(answer ? '已經在跑的面板沒辦法顯示，請關掉它的分頁再試一次。' : `埠 ${controlPort} 被別的程式占用，面板沒有啟動。`, { cause: e });
  }

  try {
    signal?.addEventListener('abort', abort);
    const target = await findPage(host, port);
    cdp = await withTimeout(CDP({ host, port, target: target.id }), 5000, 'CDP attach');
    // The tab was closed, TradingView quit or the connection dropped: nothing is left to clean.
    const lost = () => { gone = true; stop(); };
    cdp.on('disconnect', lost);
    cdp.on('Inspector.detached', lost);
    cdp.on('Inspector.targetCrashed', lost);
    await withTimeout(Promise.all([cdp.Runtime.enable(), cdp.Page.enable()]), 5000, 'CDP domain enable');
    await cdp.Runtime.addBinding({ name: BINDING, executionContextName: WORLD });
    cdp.on('Runtime.bindingCalled', event => { message(event).catch(e => log(explain(e).error)); });
    // A reload empties the page; the load event brings the panel back.
    cdp.on('Page.frameNavigated', ({ frame }) => { if (!frame.parentId) world = null; });
    cdp.on('Page.loadEventFired', () => { serial(mount).catch(() => {}); });

    if (signal?.aborted) throw new Error('stopped before it started');
    if (!await serial(mount)) throw new NoTabError('這個分頁現在開的不是可以用的「STL 重播練習」版面。');
    if (signal?.aborted) throw new Error('stopped before it started');

    // Another program (the window, the CLI) may change the files: show what they say, on the event.
    await mkdir(context.dir, { recursive: true });
    watcher = watch(context.dir, (type, name) => {
      if (name && !WATCHED.has(name)) return;
      clearTimeout(debounce);
      debounce = setTimeout(() => {
        if (stopping) return;
        if (!dispatcher.running) serial(sync).catch(() => {});
        else if (forwarding) progress().catch(() => {});
      }, 150);
    });
  } catch (e) {
    ready();
    await stop();
    if (cdp && !gone) await cdp.close().catch(() => {}); // attached after a stop had already run
    throw e;
  }
  ready();
  return { already_running: false, stop, stopped };
}
