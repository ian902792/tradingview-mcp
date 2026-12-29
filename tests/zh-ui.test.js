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
  CLICK_PINE_BUTTON, EDITOR_STATE_JS, FIND_MONACO, ON_SCREEN_JS, FIND_RUN_BUTTON, menuItemJS, flyoutItemRectJS, assertBufferReplaceable,
} from '../src/core/pine.js';
import { isNewTabTitle, matchTabs } from '../src/core/tab.js';
import { tabMatch, identifyActivePage, TAB_LAYOUT_NAME_JS } from '../src/connection.js';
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
    getBoundingClientRect: () => ({ x: 0, y: 0, width: visible ? 10 : 0, height: visible ? 10 : 0 }),
    getClientRects: () => (visible ? [{}] : []),
    closest: () => null,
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
  const editor = { getValue: () => source, getDomNode: () => el('') };
  const monaco = { ...el(''), __reactFiber$x: { memoizedProps: { value: { monacoEnv: { editor: { getEditors: () => [editor] } } } } } };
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

// ── A closed Pine editor's leftover copies ──

// As seen on the desktop app with the editor closed: one copy without any box inside the dialog,
// and Monaco's overlay container, zero-sized, under #overlap-manager-root.
function ghostPage({ open = false, productsClicks = [] } = {}) {
  const hidden = el('', { visible: false });
  const overlay = { ...el(''), getBoundingClientRect: () => ({ width: 0, height: 0 }), getClientRects: () => [{}], closest: s => (s === '#overlap-manager-root' ? {} : null) };
  const real = el('');
  const editors = [hidden, overlay, ...(open ? [real] : [])];
  const env = { editor: { getEditors: () => (open ? [{ getDomNode: () => real }] : [{ getDomNode: () => hidden }]) } };
  for (const e of editors) e.__reactFiber$x = { memoizedProps: { value: { monacoEnv: env } } };
  const button = el('', { onClick: () => productsClicks.push('pine') });
  return { document: { querySelector: s => (s.includes('"Pine"') ? button : null), querySelectorAll: s => (s.includes('monaco-editor') ? editors : []) } };
}

test('a closed editor with leftover copies is not on screen, so it gets opened', () => {
  const clicks = [];
  const page_ = ghostPage({ productsClicks: clicks });
  assert.equal(vm.runInNewContext(FIND_MONACO, page_).onScreen, false);
  vm.runInNewContext(CLICK_PINE_BUTTON, page_);
  assert.deepEqual(clicks, ['pine']);
  assert.equal(page_.document.querySelectorAll('.monaco-editor').some(vm.runInNewContext(`(${ON_SCREEN_JS})`)), false);
});

test('an open editor beside the leftovers is found and not clicked closed', () => {
  const clicks = [];
  const page_ = ghostPage({ open: true, productsClicks: clicks });
  assert.equal(vm.runInNewContext(FIND_MONACO, page_).onScreen, true);
  vm.runInNewContext(CLICK_PINE_BUTTON, page_);
  assert.deepEqual(clicks, []);
});

test('selfcheck reports the Pine checks as unknown with only leftover copies', () => {
  const { document } = ghostPage();
  const got = vm.runInNewContext(pageProbe(PAGE_CHECKS), { document: { ...document, documentElement: { lang: 'zh-TW' } }, window: {} });
  for (const id of ['pine_title', 'pine_save_button', 'pine_run_button', 'pine_version']) assert.equal(got.checks[id], 'closed', id);
});

test('selfcheck: a missing fullscreen button is unknown, not missing', async () => {
  const page_ = allFound();
  page_.checks.fullscreen_button = 'missing';
  const r = await selfcheck({ _deps: { evaluate: async () => page_, probeShell: shell, probeLanding: noLanding } });
  assert.deepEqual([r.success, r.checks.find(c => c.id === 'fullscreen_button').status], [true, 'unknown']);
});

// ── Tabs ──

// As the desktop app shows them: the tab bar draws "/ name", the chart page reports "name".
const tabBarName = text => vm.runInNewContext(`(${TAB_LAYOUT_NAME_JS})`)({ querySelector: () => (text === null ? null : { textContent: text }) });
const entry = (name, symbol = 'VRSN', i = 0) => ({ key: `t${i}`, active: i === 0, layout: name && tabBarName(`/ ${name}`), symbol, title: symbol });
const page = (id, layout, symbol = 'NASDAQ:VRSN') => ({ id, is_chart: true, chart_id: id, symbol, layout });

test('only the leading separator is removed from the tab bar name', () => {
  assert.equal(tabBarName('/ AI 回測'), 'AI 回測');
  assert.equal(tabBarName('/ A / B'), 'A / B');
  assert.equal(tabBarName('/abc'), '/abc');
  assert.equal(tabBarName(null), null);
});

for (const [a, b] of [['IanHWorkspace', 'AI 回測'], ['Research', 'Backtest']]) {
  test(`two tabs on one symbol are matched by name, for switching and following (${a})`, () => {
    const pages = [page('p2', b), page('p1', a)];
    const bar = [entry(a, 'VRSN', 0), entry(b, 'VRSN', 1)];
    assert.deepEqual(matchTabs(bar, pages).map(m => m.target.id), ['p1', 'p2']);
    for (const [i, id] of [[0, 'p1'], [1, 'p2']]) {
      assert.equal(identifyActivePage(bar[i], pages).id, id);
      assert.deepEqual(pages.map(p => tabMatch(bar[i], p)), pages.map(p => (p.id === id ? 2 : 0)));
    }
  });
}

test('same name and symbol twice is ambiguous, never guessed', () => {
  const pages = [page('p1', 'AAA'), page('p2', 'AAA')];
  const bar = [entry('AAA'), entry('AAA', 'VRSN', 1)];
  assert.deepEqual(matchTabs(bar, pages).map(m => [m.target, m.ambiguous]), [[null, true], [null, true]]);
  assert.equal(identifyActivePage(bar[0], pages), null);
});

test('a tab name that no page has does not fall back to the symbol', () => {
  assert.deepEqual(matchTabs([entry('Gone')], [page('p1', 'AAA')]).map(m => m.target), [null]);
  assert.equal(identifyActivePage(entry('Gone'), [page('p1', 'AAA')]), null);
});

test('without a tab bar name only a unique symbol matches', () => {
  assert.deepEqual(matchTabs([entry(null)], [page('p1', 'AAA')]).map(m => m.target.id), ['p1']);
  assert.deepEqual(matchTabs([entry(null), entry(null, 'VRSN', 1)], [page('p1', 'AAA')]).map(m => m.target), [null, null]);
  assert.equal(identifyActivePage(entry(null), [page('p1', 'AAA'), page('p2', 'BBB')]), null);
  assert.equal(identifyActivePage(entry(null), [page('p1', 'AAA'), page('p2', 'BBB', 'NASDAQ:AAPL')]).id, 'p1');
});

/** Fake desktop with a tab bar whose active entry is `active`, and two chart pages. */
const desktop = (active, pages) => startFakeCdp({
  targets: [...Object.keys(pages).map(id => ({ id, url: `https://www.tradingview.com/chart/${id}/` })), { id: 'shell', url: 'file:///window/index.html' }],
  respond: (e, target) => (target === 'shell' ? (e.includes('.tab.active') ? { id: 't', ...active } : null)
    : e.includes('api.layoutName') ? pages[target] : e.includes('setSymbol') ? {} : undefined),
});
const PAGES = { p1: { layout: 'IanHWorkspace', symbol: 'NASDAQ:VRSN' }, p2: { layout: 'AI 回測', symbol: 'NASDAQ:VRSN' } };

test('the CLI follows the active tab when both show the same symbol', async () => {
  const fake = await desktop({ layout: 'AI 回測', symbol: 'VRSN' }, PAGES);
  try {
    await runCli(['symbol', 'AAPL'], fake.port);
    const wrote = fake.log.filter(l => l.kind === 'evaluate' && l.expression.includes('setSymbol'));
    assert.ok(wrote.length);
    assert.deepEqual([...new Set(wrote.map(l => l.target))], ['p2']);
  } finally { await fake.close(); }
});

test('the CLI changes nothing when no page matches the active tab, but still reads', async () => {
  const fake = await desktop({ layout: 'Not loaded', symbol: 'VRSN' }, PAGES);
  try {
    const r = await runCli(['symbol', 'AAPL'], fake.port);
    assert.equal(r.code, 1, r.stderr);
    assert.match(r.stderr, /ACTIVE_TAB_UNIDENTIFIED/);
    assert.equal(fake.log.some(l => l.kind === 'evaluate' && l.expression.includes('setSymbol')), false);
    const read = await runCli(['ui', 'eval', '--code', '1+1'], fake.port);
    assert.doesNotMatch(read.stderr, /ACTIVE_TAB_UNIDENTIFIED/);
  } finally { await fake.close(); }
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
const shell = async () => ({ tabs: 1, new_tab_button: true });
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
        ? (e.startsWith('!!') ? true : { tabs: 1, new_tab_button: true })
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
