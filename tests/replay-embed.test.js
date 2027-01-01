/**
 * The panel inside TradingView, against a made-up page in a headless browser of our own. The drill
 * itself runs on the fake drill page. Nothing here connects to TradingView. Skipped without a
 * browser (Playwright's headless shell, or TVRP_BROWSER=<path to a Chromium>).
 * TVRP_SHOTS=<folder> also saves screenshots.
 */
import { describe, it, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, mkdirSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:net';
import { spawn } from 'node:child_process';
import { createActions } from '../src/panel/actions.js';
import { runEmbed, NoTabError } from '../src/panel/embed.js';
import { startPanel } from '../src/panel/server.js';
import { DRILL_LAYOUT_ID } from '../src/core/replay-drill.js';
import { makePage, dateOf, SELECT } from './helpers/fake-drill-page.js';
import { findBrowser, startBrowser } from './helpers/fake-tv-browser.js';

const binary = findBrowser();
const SECRET = ['7.77', '913.5', '924.5', '135.79', 'SECRETREASON'];
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function until(check, what) {
  for (let i = 0; i < 200; i++) {
    if (await check()) return;
    await sleep(50);
  }
  assert.fail(`timed out waiting for ${what}`);
}
const freePort = () => new Promise(r => { const s = createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => r(port)); }); });

describe('replay panel embedded', { skip: binary ? false : 'no headless browser on this machine', concurrency: 1 }, () => {
  let browser, dir, ctx, tab, panel, drillPage, controlPort, messages, hold;

  before(async () => { browser = await startBrowser(binary, DRILL_LAYOUT_ID); });
  after(async () => { await browser.close(); });

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'embed-'));
    ctx = { dir: join(dir, 'drill'), bank: join(dir, 'bank') };
    mkdirSync(ctx.bank);
    const q = { id: 'Q01', tv_symbol: 'X:ABC', pick_date: dateOf(SELECT), pivot: '220', stop: '180', close: '200' };
    writeFileSync(join(ctx.bank, 'questions.json'), JSON.stringify({ questions: [q] }));
    const bars = Array.from({ length: 60 }, (_, i) => ({ date: dateOf(SELECT + 1 + i), high: i === 1 ? 111 : 101, low: 99, close: i === 40 ? 135.79 : 100 }));
    writeFileSync(join(ctx.bank, 'future_daily.json'), JSON.stringify({ questions: [{ id: q.id, tv_symbol: q.tv_symbol, pick_date: q.pick_date, price_factor: 0.5, pick_close: 100, pivot: 110, stop: 90, bars }] }));
    writeFileSync(join(ctx.bank, 'answers.json'), JSON.stringify({ answers: [{ id: 'Q01', symbol: 'ABC', pick_date: dateOf(SELECT), triggered: true,
      r_gross: 7.77, entry_date: '2099-01-01', entry_price: 1827, exit_date: '2099-02-01', exit_price: 1849, reason: 'SECRETREASON', still_open: false }] }));
    let clock = 0;
    drillPage = makePage({ ranges: { 2: { high: 111, low: 99, close: 100 } } });
    drillPage.clock = () => clock;
    const actions = createActions(ctx, {
      tabs: { list: async () => ({ tabs: [{ index: 0, chart_id: DRILL_LAYOUT_ID }] }), switchTab: async () => ({ chart_id: DRILL_LAYOUT_ID, tab_id: 'T1' }) },
      pin() {}, unpin() {}, disconnect: async () => {},
      // `hold` keeps the second jump waiting, to look at a running fast-forward.
      drillDeps: { evaluate: async (js, options) => { if (hold && js.includes('doJump') && drillPage.jumps.length) await hold; return drillPage.evaluate(js, options); }, getReplayApi: async () => {}, sleep: async ms => { clock += ms; }, now: () => clock, protectionRoot: join(dir, 'state') },
    });
    controlPort = await freePort();
    hold = null;
    messages = [];
    tab = await browser.openTab();
    const options = { controlPort, ...ctx, actions, host: '127.0.0.1', port: browser.port, protectionRoot: join(dir, 'state'), log: m => messages.push(m) };
    panel = await runEmbed(options);
    panel.options = options;
  });
  afterEach(async () => {
    await panel.stop();
    await tab.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  });

  const text = () => tab.js("document.getElementById('tvrp')?.innerText || ''");
  const count = () => tab.js("document.querySelectorAll('#tvrp').length");
  const shapes = () => tab.js('Object.entries(fake.shapes).flatMap(([i, list]) => Object.keys(list).map(id => i + id))');
  const ours = () => tab.js("Object.values(fake.shapes).flatMap(l => Object.entries(l).filter(([id]) => id !== 'own').map(([, v]) => v))");
  const rect = () => tab.js("JSON.parse(JSON.stringify(document.getElementById('tvrp').getBoundingClientRect()))");
  const records = () => (existsSync(join(ctx.dir, 'log.jsonl')) ? readFileSync(join(ctx.dir, 'log.jsonl'), 'utf8').split('\n').filter(Boolean).map(JSON.parse) : []);
  const shot = async name => {
    if (!process.env.TVRP_SHOTS) return;
    await sleep(100);
    const { data } = await tab.cdp.Page.captureScreenshot({ format: 'png' });
    mkdirSync(process.env.TVRP_SHOTS, { recursive: true });
    writeFileSync(join(process.env.TVRP_SHOTS, `${name}.png`), Buffer.from(data, 'base64'));
  };
  // Nothing of the answers or the future is anywhere in the page before the record is written.
  const clean = async () => {
    const everything = await tab.js('document.documentElement.outerHTML + JSON.stringify(fake.shapes)');
    for (const s of SECRET) assert.ok(!everything.includes(s), `leaked ${s}`);
  };
  async function startQuestion() {
    await tab.click('開始');
    await until(async () => (await text()).includes('選股日收盤') && (await ours()).length === 4, 'the first stop');
  }

  it('runs a question on real clicks, with our own lines only while it is open', async () => {
    await until(async () => (await text()).includes('今天練什麼'), 'the start screen');
    await startQuestion();
    await clean();
    assert.deepEqual([...new Set((await ours()).map(s => `${s.options.text}:${s.price}`))].sort(), ['停損 90:90', '樞紐 110:110']);
    for (const { options } of await ours()) assert.deepEqual([options.disableSave, options.disableUndo, options.lock], [true, true, true]);
    assert.deepEqual((await ours()).map(s => s.time), Array(4).fill(1700000000));

    await tab.click('突破樞紐才買');
    await tab.click('自己寫');
    await until(() => tab.js("!!document.querySelector('#tvrp input')"), 'the input');
    await tab.js("document.querySelector('#tvrp input').scrollIntoView({ block: 'nearest' })");
    const at = await tab.js("(() => { const r = document.querySelector('#tvrp input').getBoundingClientRect(); return [r.x + 20, r.y + r.height / 2]; })()");
    await tab.mouse('mousePressed', ...at);
    await tab.mouse('mouseReleased', ...at);
    await tab.cdp.Input.dispatchKeyEvent({ type: 'keyDown', key: 'a', code: 'KeyA', text: 'a' });
    await tab.cdp.Input.dispatchKeyEvent({ type: 'keyUp', key: 'a', code: 'KeyA' });
    await tab.cdp.Input.insertText({ text: '量縮很好' });
    assert.equal(await tab.js("document.querySelector('#tvrp input').value"), 'a量縮很好');
    assert.equal(await tab.js('fake.hotkeys'), 0);
    await tab.click('快轉到下一個關鍵點');
    await until(async () => (await text()).includes('股價碰到樞紐'), 'the pivot stop');
    await clean();
    assert.equal(JSON.parse(readFileSync(join(ctx.dir, 'state.json'), 'utf8')).stops[0].reason, 'a量縮很好');

    await tab.click('這次不買');
    await tab.click('結束這題');
    await tab.click('再按一次');
    await until(async () => (await text()).includes('這一題結束'), 'the result');
    await until(async () => (await ours()).length === 0, 'our lines to go');
    assert.deepEqual(await shapes(), ['0own']);
    assert.ok((await tab.js('fake.removed')).every(([, id, o]) => id !== 'own' && o.disableUndo));
    assert.equal(records().length, 1);
  });

  it('cannot be driven by the page: no binding in its world, and a script click does nothing', async () => {
    await until(async () => (await text()).includes('開始'), 'the start screen');
    assert.equal(await tab.js('typeof window.tvrpSend'), 'undefined');
    assert.equal(await tab.js('typeof window.__tvrp'), 'undefined');
    await tab.js("[...document.querySelectorAll('#tvrp button')].forEach(b => { b.click(); b.dispatchEvent(new MouseEvent('click', { bubbles: true })); b.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0 })); })");
    await sleep(500);
    assert.equal(drillPage.calls.length, 0);
    assert.equal(await count(), 1);
    assert.equal(records().length, 0);
  });

  const size = (width, height = 800) => tab.cdp.Emulation.setDeviceMetricsOverride({ width, height, deviceScaleFactor: 1, mobile: false });
  // Every part of the button is inside the panel, without scrolling.
  const visible = async label => {
    const ok = await tab.js(`(() => { const b = [...document.querySelectorAll('#tvrp button')].find(x => x.textContent.startsWith(${JSON.stringify(label)}));
      if (!b) return false; const r = b.getBoundingClientRect(), p = document.getElementById('tvrp-body').getBoundingClientRect();
      return document.getElementById('tvrp-body').scrollTop === 0 && r.top >= p.top && r.bottom <= p.bottom && r.bottom <= innerHeight; })()`);
    assert.ok(ok, `${label} is not in view`);
  };
  const columns = () => tab.js("new Set([...document.querySelectorAll('#tvrp .cols > div')].map(d => Math.round(d.getBoundingClientRect().x))).size");
  const box = async () => { const r = await rect(); return [r.x, r.y, r.width, r.height].map(Math.round); };
  const at = (expected, what) => until(async () => JSON.stringify(await box()) === JSON.stringify(expected), `${what}: ${expected}`);

  it('docks over the bottom account panel, side by side, and shows the date a fast-forward has reached', async () => {
    await until(async () => (await text()).includes('開始'), 'the panel');
    await size(1512, 861);
    await tab.js('fake.bottom(291)');
    await at([56, 570, 1406, 291], 'the bottom panel');
    assert.equal(await columns(), 3);
    await visible('開始');
    await shot('1-啟動');
    await startQuestion();
    await visible('突破樞紐才買');
    await visible('快轉到下一個關鍵點');
    await shot('2-停點');

    await tab.js('fake.order(true)');
    await at([56, 570, 1091, 291], 'beside the order panel');
    assert.equal(await columns(), 3);
    await visible('快轉到下一個關鍵點');
    await shot('5-下單面板');
    await size(1100, 861);
    await at([56, 570, 679, 291], 'a narrower window');
    assert.equal(await columns(), 2);
    await visible('快轉到下一個關鍵點');
    await size(1512, 861);
    await tab.js('fake.order(false)');
    await at([56, 570, 1406, 291], 'the full width again');

    let release;
    hold = new Promise(r => { release = r; });
    await tab.click('突破樞紐才買');
    await tab.click('快轉到下一個關鍵點');
    await until(async () => (await text()).includes(`快轉中：已到 ${dateOf(SELECT + 1)}`), 'the date reached');
    await clean();
    const calls = drillPage.calls.length;
    await sleep(500);
    assert.equal(drillPage.calls.length, calls, 'showing the date asks TradingView nothing');
    release();
    await until(async () => (await text()).includes('股價碰到樞紐'), 'the pivot stop');
    assert.ok(!(await text()).includes('快轉中'));

    await tab.click('這次不買');
    await tab.click('結束這題');
    await tab.click('再按一次');
    await until(async () => (await text()).includes('這一題結束'), 'the result');
    assert.equal(await columns(), 3);
    await visible('看今天摘要');
    await shot('3-結算');

    await tab.click('收合');
    await until(async () => (await rect()).height < 60, 'the fold');
    assert.deepEqual((await box()).slice(0, 2), [1162, 570]);
    assert.equal((await box())[2], 300);
    await shot('4-收合');
  });

  it('keeps the buttons in view in the smallest docks', async () => {
    await until(async () => (await text()).includes('開始'), 'the panel');
    // 520x250: two columns beside the order panel. 860x250: three.
    await size(941);
    await tab.js('fake.bottom(250); fake.order(true)');
    await at([56, 550, 520, 250], 'the smallest dock');
    await visible('開始');
    await startQuestion();
    const check = async labels => { for (const label of labels) await visible(label); };
    const initial = ['突破樞紐才買', '先觀察', '不做這檔', '快轉到下一個關鍵點', '我記得這段行情', '結束這題', '回首頁'];
    await check(initial);
    await shot('6-最小停靠');
    await size(916, 800);
    await tab.js('fake.order(false)');
    await at([56, 550, 810, 250], 'wider, still two columns');
    await check(initial);
    await size(966);
    await at([56, 550, 860, 250], 'three columns');
    assert.equal(await columns(), 3);
    await check(initial);
    await size(941);
    await tab.js('fake.order(true)');
    await at([56, 550, 520, 250], 'the smallest dock again');
    await tab.click('不做這檔');
    await tab.click('自己寫');
    // Choosing a reason may scroll to it; the buttons are in view again at the top.
    await tab.js("document.getElementById('tvrp-body').scrollTop = 0");
    await check(['不做這檔', '直接結算', '繼續看它後來怎樣', '結束這題', '回首頁']);
    await tab.click('直接結算');
    await until(async () => (await text()).includes('這一題結束'), 'the result');
    await check(['想再練', '看今天摘要']);
  });

  it('goes upright in the 15m chart without a bottom panel, keeps a dragged place, and docks again on request', async () => {
    await until(async () => (await text()).includes('開始'), 'the panel');
    await size(1512, 861);
    const chart = await tab.js("document.querySelectorAll('.chart-container')[1].getBoundingClientRect().x");
    const upright = [Math.round(chart + 8), 80, 320];
    for (const height of [0, 200]) {
      await tab.js(`fake.bottom(${height})`);
      await until(async () => JSON.stringify((await box()).slice(0, 3)) === JSON.stringify(upright), 'the left of the 15m chart');
    }
    await tab.js('fake.bottom(291)');
    await at([56, 570, 1406, 291], 'docked');

    const title = () => tab.js("(() => { const r = document.getElementById('tvrp-title').getBoundingClientRect(); return [r.x + 10, r.y + r.height / 2]; })()");
    const [x, y] = await title();
    // A click on the title bar is not a drag.
    await tab.mouse('mousePressed', x, y);
    await tab.mouse('mouseReleased', x, y);
    assert.deepEqual(await box(), [56, 570, 1406, 291]);
    assert.equal(await tab.js("document.getElementById('tvrp-home').getBoundingClientRect().width"), 0, 'nothing to go back from');
    await tab.mouse('mousePressed', x, y);
    await tab.mouse('mouseMoved', x + 400, y - 400, { buttons: 1 });
    await tab.mouse('mouseReleased', x + 400, y - 400);
    assert.deepEqual((await box()).slice(0, 3), [456, 170, 320]);
    assert.equal(await columns(), 1);
    await until(() => existsSync(join(ctx.dir, 'embed.json')) && readFileSync(join(ctx.dir, 'embed.json'), 'utf8').includes('"top":170'), 'the saved place');
    await tab.cdp.Page.reload();
    await until(async () => (await tab.js('!!window.fake').catch(() => false)) && (await text()).includes('開始'), 'the panel after a reload');
    await size(1512, 861);
    await tab.js('fake.bottom(291)');
    await sleep(200);
    assert.deepEqual((await box()).slice(0, 3), [456, 170, 320], 'the dragged place wins over docking');
    await tab.click('回到底部');
    await at([56, 570, 1406, 291], 'docked again');
    await until(() => !readFileSync(join(ctx.dir, 'embed.json'), 'utf8').includes('"top"'), 'the place to be forgotten');
  });

  it('keeps TradingView styles out, stays clear of the order panel, drags, folds and survives a reload', async () => {
    await until(async () => (await text()).includes('開始'), 'the panel');
    assert.equal(await tab.js("getComputedStyle(document.querySelector('#tvrp h2')).letterSpacing"), 'normal');
    assert.notEqual(await tab.js("getComputedStyle(document.querySelector('#tvrp h2')).color"), 'rgb(255, 0, 0)');
    const first = await rect();
    assert.ok(first.right <= 1280 - 45 - 60 && first.top >= 40 && first.bottom <= 800, JSON.stringify(first));

    await tab.js(`const o = document.createElement('div'); o.dataset.name = 'order-panel'; o.style.cssText = 'position:fixed;right:45px;width:315px;top:40px;bottom:0;background:#333'; document.body.append(o);`);
    await until(async () => (await rect()).right <= 1280 - 45 - 315, 'the panel to move aside');
    await tab.js("document.querySelector('[data-name=order-panel]').remove()");
    await until(async () => (await rect()).right === first.right, 'the panel to move back');

    // A narrow window: 280px are left of the order panel.
    await size(640);
    await tab.js(`const n = document.createElement('div'); n.dataset.name = 'order-panel'; n.style.cssText = 'position:fixed;right:45px;width:315px;top:40px;bottom:0;background:#333'; document.body.append(n);`);
    await until(async () => (await rect()).right <= 280, 'the panel to fit beside the order panel');
    assert.ok((await rect()).x >= 0);
    assert.equal(await tab.js("[100, 300, 500, 700].some(y => document.elementFromPoint(285, y)?.closest('#tvrp'))"), false);
    await tab.js("document.querySelector('[data-name=order-panel]').remove()");
    await size(1280);
    await until(async () => (await rect()).right === first.right, 'the panel at full width again');

    const grab = await tab.js("(() => { const r = document.getElementById('tvrp-title').getBoundingClientRect(); return [r.x + 10, r.y + r.height / 2]; })()");
    const events = await tab.js('fake.chartEvents');
    await tab.mouse('mousePressed', grab[0], grab[1]);
    await tab.mouse('mouseMoved', grab[0] - 300, grab[1] + 100, { buttons: 1 });
    await tab.mouse('mouseReleased', grab[0] - 300, grab[1] + 100);
    await tab.cdp.Input.dispatchMouseEvent({ type: 'mouseWheel', x: grab[0] - 300, y: grab[1] + 200, deltaX: 0, deltaY: 200 });
    const moved = await rect();
    assert.deepEqual([moved.x, moved.y], [first.x - 300, first.y + 100]);
    assert.equal(await tab.js('fake.chartEvents'), events);

    await tab.click('收合');
    await until(async () => (await rect()).height < 60, 'the fold');
    await until(() => existsSync(join(ctx.dir, 'embed.json')) && JSON.parse(readFileSync(join(ctx.dir, 'embed.json'), 'utf8')).collapsed, 'the saved place');

    await tab.cdp.Page.reload();
    await until(async () => (await tab.js('!!window.fake').catch(() => false)) && (await text()).includes('展開'), 'the panel after a reload');
    assert.equal(await count(), 1);
    assert.ok((await rect()).height < 60);
    await tab.click('展開');
    await until(async () => (await text()).includes('開始'), 'the opened panel');
  });

  it('draws the lines again after a reload, leaves when the layout changes and comes back', async () => {
    await startQuestion();
    await tab.cdp.Page.reload();
    await until(async () => (await tab.js('!!window.fake').catch(() => false)) && (await ours()).length === 4, 'the lines after a reload');
    await tab.js("fake.switchLayout('OTHER')");
    await until(async () => (await count()) === 0, 'the panel to go');
    assert.deepEqual(await tab.js('fake.removed'), [], 'nothing is removed on another layout');
    await tab.js(`fake.switchLayout('${DRILL_LAYOUT_ID}')`);
    assert.deepEqual(await runEmbed(panel.options), { already_running: true });
    await until(async () => (await count()) === 1, 'the panel to return');
  });

  it('refuses while the tab shows another layout', async () => {
    await until(async () => (await text()).includes('開始'), 'the panel');
    // Changed without telling anyone: the button itself has to notice.
    await tab.js("fake.uid = 'OTHER'");
    await tab.click('開始');
    await until(async () => (await count()) === 0, 'the panel to go');
    assert.equal(drillPage.calls.length, 0);
    await assert.rejects(() => runEmbed(panel.options), NoTabError);
  });

  it('shows what another program wrote, and a failing line does not stop the practice', async () => {
    await until(async () => (await text()).includes('開始'), 'the panel');
    await tab.js('fake.failShapes = true');
    const other = panel.options.actions;
    await other.start({ mode: 'next', target: 1, fresh: true });
    await until(async () => (await text()).includes('選股日收盤'), 'the question from elsewhere');
    assert.equal((await ours()).length, 0);
    assert.equal(await count(), 1);
  });

  it('is one panel however often it is started, and "close" ends the program and removes only its own', async () => {
    await startQuestion();
    assert.deepEqual(await runEmbed(panel.options), { already_running: true });
    assert.equal(await count(), 1);
    await tab.click('關閉面板');
    await panel.stopped;
    assert.equal(await count(), 0);
    assert.equal(await tab.js("!!document.getElementById('tvrp-style')"), false);
    assert.deepEqual(await shapes(), ['0own']);
    // The port is free again.
    const again = await runEmbed(panel.options);
    assert.equal(again.already_running, false);
    await until(async () => (await ours()).length === 4 && (await count()) === 1, 'the panel again with its lines');
    await again.stop();
  });

  it('ends itself when the tab closes', async () => {
    await tab.close();
    await panel.stopped;
    await assert.rejects(() => runEmbed(panel.options), NoTabError);
  });

  it('--background returns once the panel is up and leaves no process after the tab closes', async () => {
    await panel.stop();
    const env = { ...process.env, HOME: dir, TV_CDP_HOST: '127.0.0.1', TV_CDP_PORT: String(browser.port), TV_PANEL_EMBED_PORT: String(await freePort()) };
    const run = () => new Promise(resolve => {
      const child = spawn(process.execPath, ['src/cli/index.js', 'replay', 'panel', '--embed', '--background', '--bank', ctx.bank], { env });
      let out = '';
      child.stdout.on('data', d => { out += d; });
      child.stderr.on('data', d => { out += d; });
      child.on('exit', code => resolve({ code, out }));
    });
    // `ps` is the only way to see a detached process; the port is held exactly while it lives.
    const held = () => new Promise(resolve => {
      const probe = createServer().once('error', () => resolve(true));
      probe.listen(Number(env.TV_PANEL_EMBED_PORT), '127.0.0.1', () => probe.close(() => resolve(false)));
    });
    const first = await run();
    assert.equal(first.code, 0, first.out);
    assert.equal(await count(), 1);
    assert.equal(await held(), true);
    const second = await run();
    assert.deepEqual([second.code, JSON.parse(second.out).already_running], [0, true]);
    assert.equal(await count(), 1);
    await tab.close();
    await until(async () => !await held(), 'the background program to end');
    const none = await run();
    assert.equal(none.code, 3, none.out);
    assert.match(none.out, /找不到「STL 重播練習」分頁/);
  });

  it('draws the same screens in the narrow window', async () => {
    const window = await startPanel({ port: 0, ...ctx, actions: panel.options.actions });
    try {
      await panel.stop();
      await tab.cdp.Page.navigate({ url: window.url });
      const page = () => tab.js('document.body.innerText').catch(() => '');
      await until(async () => (await page()).includes('開始'), 'the window');
      const at = await tab.js("(() => { const r = [...document.querySelectorAll('button')].find(b => b.textContent === '開始').getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; })()");
      await tab.mouse('mousePressed', ...at);
      await tab.mouse('mouseReleased', ...at);
      await until(async () => (await page()).includes('選股日收盤'), 'the first stop in the window');
    } finally {
      window.server.close();
      window.server.closeAllConnections();
    }
  });

  it('stops cleanly when told to while starting', async () => {
    await panel.stop();
    const controller = new AbortController();
    const starting = runEmbed({ ...panel.options, signal: controller.signal });
    controller.abort();
    await assert.rejects(() => starting);
    assert.equal(await count(), 0);
  });
});
