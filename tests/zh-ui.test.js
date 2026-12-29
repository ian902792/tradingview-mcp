/**
 * Interface-language tests: every fixed match has an English and a Traditional Chinese case.
 * No TradingView needed: page expressions run against small fake documents, and anything that
 * opens a CDP connection talks to tests/helpers/fake-cdp.js on a random local port.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { startFakeCdp } from './helpers/fake-cdp.js';
import { exactSource, containsSource, menuSource, isUntitledTitle, sectionAliases, words } from '../src/core/labels.js';
import {
  CLICK_PINE_BUTTON, EDITOR_STATE_JS, FIND_RUN_BUTTON, menuItemJS, flyoutItemRectJS, assertBufferReplaceable,
} from '../src/core/pine.js';
import { isNewTabTitle, matchTabs } from '../src/core/tab.js';
import { tabMatch, SHELL_TAB_CHART_IDS_JS, PAGE_TAB_JS } from '../src/connection.js';
import { EDITOR_SCRIPT_IDS } from '../src/layout-safety.js';
import { KEY_BUTTON_PATTERNS } from '../src/core/health.js';
import { pageProbe, PAGE_CHECKS, selfcheck, languageOf } from '../src/core/selfcheck.js';

const CLI = fileURLToPath(new URL('../src/cli/index.js', import.meta.url));
const re = source => new RegExp(source, 'i');

// A minimal element: enough of the DOM for the page expressions under test.
function el(text = '', { attrs = {}, visible = true, onClick, className = '' } = {}) {
  return {
    textContent: text, className, children: [], offsetParent: visible ? {} : null,
    getAttribute: n => attrs[n] ?? null,
    getBoundingClientRect: () => ({ x: 0, y: 0, width: 10, height: 10 }),
    getClientRects: () => (visible ? [{}] : []),
    querySelector: () => null, querySelectorAll: () => [],
    click: () => onClick?.(),
  };
}

for (const [lang, title] of [['en', 'New tab'], ['zh-Hant', '新頁籤']]) {
  test(`${lang}: new-tab page title is recognised`, () => {
    assert.equal(isNewTabTitle(title), true);
    assert.equal(isNewTabTitle(`${title} 2`), false);
  });
}

for (const [lang, products, entry] of [['en', 'Products', 'Pine Editor'], ['zh-Hant', '產品', 'Pine編輯器']]) {
  test(`${lang}: Pine editor opens from the Products menu when the toolbar has no Pine button`, async () => {
    const clicked = [];
    let menuOpen = false;
    const productsButton = el('', { onClick: () => { menuOpen = true; clicked.push('products'); } });
    const item = el(entry, { onClick: () => clicked.push('editor') });
    const document = {
      querySelector: sel => (sel.includes(`button[aria-label="${products}"]`) ? productsButton : null),
      querySelectorAll: sel => (menuOpen && sel.includes('menuitem') ? [el('Pine Screener'), item] : []),
    };
    await vm.runInNewContext(CLICK_PINE_BUTTON, { document, setTimeout: f => setImmediate(f) });
    assert.deepEqual(clicked, ['products', 'editor']);
  });
}

test('an open Pine editor is left alone', () => {
  let clicks = 0;
  const document = { querySelector: () => el('', { onClick: () => clicks++ }), querySelectorAll: () => [el('')] };
  vm.runInNewContext(CLICK_PINE_BUTTON, { document });
  assert.equal(clicks, 0);
});

const menu = items => ({ document: { querySelectorAll: () => items } });
for (const [lang, save, open, create, others] of [
  ['en', 'Save script⌘S', 'Open script…⌘O', 'Create new', ['Save script as…', 'Save layout']],
  ['zh-Hant', '儲存腳本⌘S', '開啟腳本…⌘O', '建立新的', ['儲存版面', '將腳本另存為']],
]) {
  test(`${lang}: Pine title menu rows`, () => {
    let got = [];
    const rows = [...others.map(t => el(t)), ...[save, open, create].map(t => el(t, { onClick: () => got.push(t) }))];
    vm.runInNewContext(menuItemJS('saveScript', 'click'), menu(rows));
    vm.runInNewContext(menuItemJS('openScript', 'click'), menu(rows));
    assert.deepEqual(got, [save, open]);
    assert.ok(vm.runInNewContext(menuItemJS('createNew', 'rect'), menu(rows)));
    assert.equal(re(menuSource('save')).test(lang === 'en' ? 'Save layout' : '儲存版面'), false);
  });
}

for (const [lang, label] of [['en', 'Indicator'], ['zh-Hant', '指標']]) {
  test(`${lang}: the flyout entry is taken from the menu, not from the toolbar`, () => {
    const at = x => ({ ...el(label), getBoundingClientRect: () => ({ x, y: 0, width: 10, height: 10 }) });
    const toolbar = at(100), inMenu = at(500);
    const document = {
      querySelectorAll: sel => (sel === '*' ? [toolbar, inMenu] : [{ querySelectorAll: () => [inMenu] }]),
    };
    assert.equal(vm.runInNewContext(flyoutItemRectJS('indicator'), { document }).x, 505);
  });
}

// ── Editor state ──

const template = (title, extra = '') => [
  '// This Pine Script® code is subject to the terms of the Mozilla Public License 2.0 at https://mozilla.org/MPL/2.0/',
  '// © someone', '', '//@version=6',
  `strategy("${title}", overlay=true, fill_orders_on_standard_ohlc = true)`, '',
  'longCondition = ta.crossover(ta.sma(close, 14), ta.sma(close, 28))', 'if (longCondition)',
  '    strategy.entry("My Long Entry Id", strategy.long)', '',
  'shortCondition = ta.crossunder(ta.sma(close, 14), ta.sma(close, 28))', 'if (shortCondition)',
  '    strategy.entry("My Short Entry Id", strategy.short)', extra,
].join('\n');

function editorState({ title, source, version, versionTip }) {
  const editor = { getValue: () => source, getDomNode: () => ({ offsetParent: {} }) };
  const monaco = { offsetParent: {}, __reactFiber$x: { memoizedProps: { value: { monacoEnv: { editor: { getEditors: () => [editor] } } } } } };
  const document = {
    querySelector: sel => (sel.includes('pine-script-title-button') ? el(title) : null),
    querySelectorAll: sel => (sel.includes('monaco-editor') ? [monaco]
      : sel === 'button, [class*="button"]' && version ? [el(version, { attrs: { title: versionTip } })] : []),
  };
  return vm.runInNewContext(EDITOR_STATE_JS, { document });
}

for (const [lang, untitled, mine, unsavedVersion, tip] of [
  ['en', 'Untitled script', 'My strategy', 'Unsaved version', 'Select script version'],
  ['zh-Hant', '未命名腳本', '我的策略', '未儲存版本', '選擇版本'],
]) {
  test(`${lang}: the untouched strategy template is a blank script`, () => {
    const s = editorState({ title: untitled, source: template(mine) });
    assert.equal(s.line_count, 14);
    assert.deepEqual([s.is_untitled, s.pristine_template, s.unsaved], [true, true, false]);
    assertBufferReplaceable(s, { incomingTitle: 'Other' });
  });

  test(`${lang}: an edited template is user work`, () => {
    for (const source of [template(mine, 'plot(close)'), template(mine).replace('14), ta', '10), ta'), template('Desk Levels')]) {
      const s = editorState({ title: untitled, source });
      assert.deepEqual([s.pristine_template, s.unsaved], [false, true]);
      assert.throws(() => assertBufferReplaceable(s, { incomingTitle: 'Other' }), /Refusing/);
    }
  });

  test(`${lang}: a long script with the default title is not replaceable by the same title`, () => {
    const s = editorState({ title: untitled, source: template(mine, 'plot(close)') });
    assert.throws(() => assertBufferReplaceable(s, { incomingTitle: mine }), /Refusing/);
  });

  test(`${lang}: a modified saved script reports unsaved`, () => {
    const s = editorState({ title: 'Desk Levels', source: 'x', version: unsavedVersion, versionTip: tip });
    assert.deepEqual([s.version_label, s.unsaved], [unsavedVersion, true]);
  });

  test(`${lang}: layout safety knows the untitled script`, async () => {
    const context = { document: { querySelectorAll: () => [el(untitled)] }, fetch: () => { throw new Error('no lookup expected'); }, RegExp };
    assert.equal((await vm.runInNewContext(EDITOR_SCRIPT_IDS, context)).untitled, true);
    assert.equal(isUntitledTitle(untitled), true);
  });
}

test('a saved script whose name only starts with the Chinese untitled name stays saved', () => {
  assert.equal(isUntitledTitle('未命名腳本研究'), false);
});

for (const [lang, add, update] of [['en', 'Add to chart', 'Update on chart'], ['zh-Hant', '新增到圖表', '圖表更新']]) {
  test(`${lang}: add-to-chart button by title or text`, () => {
    for (const button of [el('', { attrs: { title: update } }), el(add)]) {
      const hit = vm.runInNewContext(FIND_RUN_BUTTON, { document: { querySelectorAll: () => [el('x'), button] } });
      assert.equal(hit.el, button);
    }
  });
}

// ── Dialogs, panels, indicator sections, tv_ui_state ──

for (const [lang, c] of Object.entries({
  en: { save: 'Save', saveLayout: 'Save layout', discard: "Don't save", prompt: 'You have unsaved changes', create: 'Create',
    name: 'My layout', watch: 'Watchlist, details, and news', add: 'Add symbol', alerts: 'Alerts', trading: 'Trading Panel',
    section: 'Technicals', version: 'Unsaved version', publish: 'Publish script', confirm: 'Save this script before adding?' },
  'zh-Hant': { save: '儲存', saveLayout: '儲存版面', discard: '不儲存', prompt: '是否儲存此腳本？', create: '建立',
    name: '我的版面', watch: '觀察清單、詳情和新聞', add: '新增商品', alerts: '快訊', trading: '交易面板',
    section: '技術指標', version: '未儲存版本', publish: '發表腳本', confirm: '新增前是否儲存此腳本？' },
})) {
  test(`${lang}: dialog, panel and button words`, () => {
    assert.match(c.save, re(exactSource('save', 'saveScript', 'ok')));
    assert.doesNotMatch(c.saveLayout, re(exactSource('save', 'saveScript', 'ok')));
    assert.match(c.discard, re(exactSource('dontSave')));
    assert.match(c.discard, re(exactSource('discardAndOpen')));
    assert.match(c.prompt, re(containsSource('unsavedPrompt')));
    assert.match(c.create, re(exactSource('create')));
    for (const [key, word] of [['newLayoutName', c.name], ['watchlist', c.watch], ['addSymbol', c.add], ['alerts', c.alerts],
      ['tradingPanel', c.trading], ['saveBeforeAdding', c.confirm]]) assert.ok(words(key).includes(word), `${key}: ${word}`);
    assert.ok(sectionAliases('Technicals').includes(c.section.toLowerCase()));
    assert.match(c.save, re(KEY_BUTTON_PATTERNS.save));
    assert.doesNotMatch(c.saveLayout, re(KEY_BUTTON_PATTERNS.save));
    assert.match(c.version, re(KEY_BUTTON_PATTERNS.unsaved_version));
    assert.match(c.publish, re(KEY_BUTTON_PATTERNS.publish_script));
  });
}

// ── Tabs ──

const bar = (chartIds, layout = null, symbol = 'VRSN') => chartIds.map((id, i) => ({ key: `t${i}`, active: i === 0, layout, symbol, title: symbol, chart_id: id }));
const page = (id, chartId, symbol = 'NASDAQ:VRSN', layout = 'Unnamed') => ({ id, is_chart: true, chart_id: chartId, symbol, layout });

for (const layout of ['Unnamed', '未命名']) {
  test(`two tabs on one symbol are told apart by layout ID (${layout})`, () => {
    const got = matchTabs(bar(['AAA', 'BBB']), [page('p2', 'BBB', 'NASDAQ:VRSN', layout), page('p1', 'AAA', 'NASDAQ:VRSN', layout)]);
    assert.deepEqual(got.map(m => m.target.id), ['p1', 'p2']);
  });
}

test('the same layout open twice with one symbol is loaded but ambiguous, never guessed', () => {
  const got = matchTabs(bar(['AAA', 'AAA']), [page('p1', 'AAA'), page('p2', 'AAA')]);
  assert.deepEqual(got.map(m => [m.target, m.ambiguous]), [[null, true], [null, true]]);
  const notLoaded = matchTabs(bar(['AAA', 'AAA']), [page('p1', 'AAA')]);
  assert.deepEqual(notLoaded.map(m => m.target), [null, null]);
});

test('the active tab is chosen by layout ID before layout name', () => {
  const active = { layout: 'Unnamed', symbol: 'VRSN', chart_id: 'BBB' };
  assert.equal(tabMatch(active, page('p1', 'AAA')), 0);
  assert.equal(tabMatch(active, page('p2', 'BBB')), 4);
  assert.equal(tabMatch({ layout: 'Unnamed', symbol: 'VRSN' }, page('p1', 'AAA')), 2);
});

test('a chart page reports its layout ID', () => {
  const window = { TradingViewApi: { layoutName: () => 'x', _activeChartWidgetWV: { value: () => ({ symbol: () => 'VRSN' }) } } };
  assert.equal(vm.runInNewContext(PAGE_TAB_JS, { window, location: { pathname: '/chart/AAA/' } }).chart_id, 'AAA');
});

test('layout IDs are read from the tab bar state', () => {
  const state = { tabs: [{ id: 't0', url: 'https://www.tradingview.com/chart/AAA/?symbol=X' }, { id: 't1', url: 'file:///new-tab.html' }] };
  const container = { __reactFiber$x: { return: { stateNode: { state } } } };
  const ids = vm.runInNewContext(SHELL_TAB_CHART_IDS_JS, { document: { querySelector: () => container } });
  assert.deepEqual(JSON.parse(JSON.stringify(ids)), { t0: 'AAA' });
});

/** Runs the CLI against a fake CDP endpoint; `until` may end it early. */
function runCli(args, port, until) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], { env: { ...process.env, TV_CDP_HOST: '127.0.0.1', TV_CDP_PORT: String(port) } });
    let stdout = '', stderr = '';
    child.stdout.on('data', d => { stdout += d; });
    child.stderr.on('data', d => { stderr += d; });
    const poll = until && setInterval(() => { if (until()) child.kill(); }, 50);
    const timer = setTimeout(() => child.kill(), 30000);
    child.on('close', code => { clearInterval(poll); clearTimeout(timer); resolve({ code, stdout, stderr }); });
  });
}

test('tv tab new passes --layout and --name through', async () => {
  const fake = await startFakeCdp({
    targets: [{ id: 'landing', url: 'file:///new-tab.html', title: '新頁籤' }],
    respond: e => (e.includes('setter.call') ? 'filled' : e.includes('btns[i].click') ? true : undefined),
  });
  try {
    const seen = () => fake.log.some(l => l.kind === 'evaluate' && l.expression.includes('btns[i].click'));
    await runCli(['tab', 'new', '--layout', 'new', '--name', '回測版面'], fake.port, seen);
    const filled = fake.log.find(l => l.kind === 'evaluate' && l.expression.includes('setter.call'));
    assert.ok(filled, 'the new-layout dialog was not filled');
    assert.match(filled.expression, /回測版面/);
    assert.match(filled.expression, /我的版面/);
  } finally { await fake.close(); }
});

// ── selfcheck ──

const allFound = () => ({ lang: 'zh-TW', chart_api: true, checks: Object.fromEntries(PAGE_CHECKS.map(c => [c.id, 'found'])) });
const shell = async () => ({ tabs: 1, chart_tabs: 1, chart_ids: 1, new_tab_button: true });
const noLanding = async () => null;

test('selfcheck: unknown is never counted as found', async () => {
  const page_ = allFound();
  page_.checks.pine_title = 'closed';
  const r = await selfcheck({ _deps: { evaluate: async () => page_, probeShell: shell, probeLanding: noLanding } });
  assert.equal(r.success, true);
  assert.equal(r.language, 'zh-Hant');
  assert.equal(r.checks.find(c => c.id === 'pine_title').status, 'unknown');
  assert.equal(r.found + r.missing + r.unknown, r.checks.length);
  assert.ok(r.unknown > 0);
});

test('selfcheck: a missing element fails', async () => {
  const page_ = allFound();
  page_.checks.indicators_button = 'missing';
  const r = await selfcheck({ _deps: { evaluate: async () => page_, probeShell: shell, probeLanding: noLanding } });
  assert.deepEqual([r.success, r.missing], [false, 1]);
});

test('selfcheck: the page probe only queries', () => {
  const source = pageProbe(PAGE_CHECKS);
  assert.doesNotMatch(source, /\.click\(|setValue|dispatchEvent|showWidget|insertText|\.focus\(/);
  const document = { documentElement: { lang: 'en' }, querySelector: () => null, querySelectorAll: () => [] };
  const got = vm.runInNewContext(source, { document, window: {} });
  assert.equal(got.chart_api, false);
  assert.equal(got.checks.indicators_button, 'missing');
  assert.equal(got.checks.pine_title, 'closed');
  assert.equal(languageOf('en'), 'en');
});

for (const [name, status, code] of [['all found', 'found', 0], ['one missing', 'missing', 1]]) {
  test(`tv selfcheck exit code, ${name}`, async () => {
    const answer = allFound();
    answer.checks.alerts_button = status;
    const fake = await startFakeCdp({
      targets: [{ id: 'page1', url: 'https://www.tradingview.com/chart/fake1234/' }, { id: 'shell', url: 'file:///window/index.html' }],
      respond: (e, target) => (target === 'shell'
        ? (e.startsWith('!!') ? true : { tabs: 1, chart_tabs: 1, chart_ids: 1, new_tab_button: true })
        : e.includes('chart_api') ? answer : undefined),
    });
    try {
      const r = await runCli(['selfcheck'], fake.port);
      assert.equal(r.code, code, r.stderr);
      assert.equal(JSON.parse(r.stdout).missing, code);
      assert.equal(fake.log.some(l => l.kind === 'cdp' && l.method.startsWith('Input.')), false);
    } finally { await fake.close(); }
  });
}
