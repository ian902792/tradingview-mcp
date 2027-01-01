/**
 * A headless browser of our own (random debug port, never 9222/9223) showing a made-up TradingView
 * page, so the embedded panel is tested through real CDP, real mouse events and a real isolated world.
 */
import CDP from 'chrome-remote-interface';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, readdirSync, readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';

// userInfo, not homedir(): tests run with HOME pointing at a temporary folder.
export function findBrowser() {
  if (process.env.TVRP_BROWSER) return process.env.TVRP_BROWSER;
  const cache = join(userInfo().homedir, 'Library', 'Caches', 'ms-playwright');
  if (!existsSync(cache)) return null;
  for (const dir of readdirSync(cache).filter(d => d.startsWith('chromium_headless_shell-')).sort().reverse()) {
    for (const arch of ['arm64', 'x64']) {
      const path = join(cache, dir, `chrome-headless-shell-mac-${arch}`, 'chrome-headless-shell');
      if (existsSync(path)) return path;
    }
  }
  return null;
}

const page = layout => `<!doctype html><html class="theme-dark"><head><meta charset="utf-8"><title>X:ABC 100</title>
<style>body{margin:0;background:#131722;color:#b2b5be;font:13px system-ui;overflow:hidden}
button,h2,input{color:red;letter-spacing:4px}
div{box-sizing:border-box}
.layout__area--top{position:fixed;left:0;right:0;top:0;height:40px;border-bottom:1px solid #2a2e39;padding:10px}
.layout__area--center{position:fixed;left:52px;right:45px;top:40px;bottom:0;display:flex}
.layout__area--bottom{position:fixed;left:56px;right:50px;bottom:0;display:none;background:#1e222d;border-top:1px solid #2a2e39;padding:10px}
.layout__area--right{position:fixed;right:0;width:45px;top:40px;bottom:0;border-left:1px solid #2a2e39}
.chart{flex:1;border-right:1px solid #2a2e39;padding:8px;position:relative}
.axis{position:absolute;right:0;top:0;bottom:0;width:60px;border-left:1px solid #2a2e39}
.bars{position:absolute;left:8px;right:62px;top:200px;height:220px;background:repeating-linear-gradient(90deg,#26a69a 0 4px,transparent 4px 9px);opacity:.5}
</style></head><body>
<div class="layout__area--top">假的 TradingView（測試用）</div>
<div class="layout__area--center"><div class="chart chart-container">日線 1D<div class="bars"></div><div class="axis"></div></div><div class="chart chart-container">15 分<div class="bars"></div><div class="axis"></div></div></div>
<div class="layout__area--right"></div>
<div class="layout__area--bottom">Replay Trading　持倉　訂單　歷史（假的帳戶面板）</div>
<script>
var state = window.fake = { uid: ${JSON.stringify(layout)}, subs: [], shapes: {}, removed: [], next: 0, hotkeys: 0, chartEvents: 0, failShapes: false };
state.shapes[0] = { own: { price: 150 } }; state.shapes[1] = {};
addEventListener('keydown', e => { if (e.target.tagName !== 'INPUT') state.hotkeys++; });
for (const type of ['wheel', 'pointerdown', 'mousedown']) document.addEventListener(type, () => state.chartEvents++);
const bars = { lastIndex: () => 5, firstIndex: () => 0, valueAt: () => [1700000000, 1, 1, 1, 1] };
const chart = i => ({
  symbol: () => 'X:ABC',
  createShape: async (point, options) => { if (state.failShapes) throw new Error('no'); const id = 's' + (++state.next); state.shapes[i][id] = { price: point.price, time: point.time, options }; return id; },
  removeEntity: (id, options) => { state.removed.push([i, id, options]); delete state.shapes[i][id]; },
  _chartWidget: { model: () => ({ model: () => ({ mainSeries: () => ({ bars: () => bars }) }) }) },
});
window.TradingViewApi = { chart, _chartWidgetCollection: { metaInfo: {
  uid: { value: () => state.uid, subscribe: f => state.subs.push(f) }, name: { value: () => 'STL 重播練習' } } } };
// The bottom account panel at a height (0 closes it), and the order panel left of the toolbar.
state.bottom = h => {
  const area = document.querySelector('.layout__area--bottom');
  area.style.display = h ? 'block' : 'none';
  area.style.height = h + 'px';
  document.querySelector('.layout__area--center').style.bottom = h + 'px';
};
state.order = open => {
  document.querySelector('[data-name=order-panel]')?.remove();
  document.querySelector('.layout__area--center').style.right = open ? '365px' : '';
  if (!open) return;
  const panel = document.createElement('div');
  panel.dataset.name = 'order-panel';
  panel.textContent = '下單面板（假的）';
  panel.style.cssText = 'position:fixed;right:50px;width:315px;top:40px;bottom:0;background:#1e222d;border-left:1px solid #2a2e39;padding:10px';
  document.body.append(panel);
};
state.switchLayout = uid => { state.uid = uid; state.subs.forEach(f => f(uid)); };
</script></body></html>`;

export async function startBrowser(binary, layout) {
  const server = createServer((req, res) => { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end(page(layout)); });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const profile = mkdtempSync(join(tmpdir(), 'tvrp-browser-'));
  const child = spawn(binary, ['--headless', '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--no-first-run',
    '--window-size=1280,800', '--no-proxy-server', 'about:blank'], { stdio: 'ignore' });
  const portFile = join(profile, 'DevToolsActivePort');
  let port = 0;
  for (let i = 0; i < 200 && !port; i++) {
    await new Promise(r => setTimeout(r, 50));
    if (existsSync(portFile)) port = Number(readFileSync(portFile, 'utf8').split('\n')[0]) || 0;
  }
  const close = async () => {
    const exited = new Promise(r => (child.exitCode !== null || child.signalCode ? r() : child.once('exit', r)));
    child.kill('SIGKILL');
    await exited;
    server.close();
    server.closeAllConnections?.();
    rmSync(profile, { recursive: true, force: true, maxRetries: 5 });
  };
  if (!port || port === 9222 || port === 9223) { await close(); throw new Error('the test browser did not start'); }

  const url = `http://127.0.0.1:${server.address().port}/tradingview.com/chart/1MToURvb/`;
  const list = async () => (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  async function openTab() {
    const tab = await (await fetch(`http://127.0.0.1:${port}/json/new?${url}`, { method: 'PUT' })).json();
    const cdp = await CDP({ host: '127.0.0.1', port, target: tab.id });
    await Promise.all([cdp.Page.enable(), cdp.Runtime.enable()]);
    await cdp.Emulation.setDeviceMetricsOverride({ width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
    const js = async expression => {
      const r = await cdp.Runtime.evaluate({ expression, returnByValue: true, awaitPromise: true });
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description);
      return r.result.value;
    };
    for (let i = 0; i < 100 && !await js('!!window.fake').catch(() => false); i++) await new Promise(r => setTimeout(r, 50));
    const mouse = (type, x, y, extra = {}) => cdp.Input.dispatchMouseEvent({ type, x, y, button: 'left', clickCount: 1, ...extra });
    // A real click on the middle of a button of the panel, found by its text.
    const find = text => js(`(() => { const b = [...document.querySelectorAll('#tvrp button')].find(x => x.textContent.startsWith(${JSON.stringify(text)}) && !x.disabled);
      if (!b) return null; b.scrollIntoView({ block: 'nearest' }); const r = b.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
    return {
      id: tab.id, cdp, js, mouse, find,
      async click(text) {
        let at = null;
        for (let i = 0; i < 100 && !(at = await find(text)); i++) await new Promise(r => setTimeout(r, 50));
        if (!at) throw new Error(`no button ${text}: ${await js("document.getElementById('tvrp')?.innerText")}`);
        await mouse('mousePressed', at.x, at.y);
        await mouse('mouseReleased', at.x, at.y);
      },
      close: async () => { await cdp.close().catch(() => {}); await fetch(`http://127.0.0.1:${port}/json/close/${tab.id}`); },
    };
  }
  return { port, url, list, openTab, close };
}
