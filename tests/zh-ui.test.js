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
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startFakeCdp } from './helpers/fake-cdp.js';
import { exactSource, containsSource, menuSource, sectionAliases, words, UNTITLED_SOURCE } from '../src/core/labels.js';
import {
  CLICK_PINE_BUTTON, EDITOR_STATE_JS, EDITOR_READY_JS, FIND_MONACO, ON_SCREEN_JS, FIND_RUN_BUTTON, FIND_RUN_BUTTON_PRESENT, menuItemJS, flyoutItemRectJS, assertBufferReplaceable,
  SAVE_DIALOG_JS, CONFIRM_SAVE_JS, UNSAVED_PROMPT_JS,
} from '../src/core/pine.js';
import { isNewTabTitle, matchTabs } from '../src/core/tab.js';
import { tabMatch, identifyActivePage, TAB_LAYOUT_NAME_JS } from '../src/connection.js';
import { EDITOR_SCRIPT_IDS, chartGate } from '../src/layout-safety.js';
import { KEY_BUTTON_PATTERNS } from '../src/core/health.js';
import { pageProbe, PAGE_CHECKS, selfcheck, languageOf } from '../src/core/selfcheck.js';

const CLI = fileURLToPath(new URL('../src/cli/index.js', import.meta.url));
const re = source => new RegExp(source, 'i');
const stateDir = mkdtempSync(join(tmpdir(), 'tv-state-'));
writeFileSync(join(stateDir, 'protected-layouts.json'), JSON.stringify({ layouts: [{ id: 'protected1' }] }));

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

// Page for the side-toolbar path: no Pine button; the Products menu rows are
// [data-qa-id="menu-inner"] [role="row"], and the button's class has "isOpened" while it is open.
function toolbarPage({ products, entry, alreadyOpen = false, pineEntry = true }) {
  const clicked = [];
  const button = el('', { className: 'btn' });
  button.click = () => { clicked.push('products'); button.className = button.className.includes('isOpened') ? 'btn' : 'btn isOpened'; };
  if (alreadyOpen) button.className = 'btn isOpened';
  const rows = [el('Pine Screener'), ...(pineEntry ? [el(entry, { onClick: () => clicked.push('editor') })] : [])];
  const document = { querySelectorAll: sel => (sel.includes(`button[aria-label="${products}"]`) ? [button]
    : sel === '[data-qa-id="menu-inner"] [role="row"]' && button.className.includes('isOpened') ? rows : []) };
  return { document, clicked };
}
const clickPine = document => vm.runInNewContext(CLICK_PINE_BUTTON, { document, setTimeout: f => setImmediate(f) });

for (const [lang, products, entry] of [['en', 'Products', 'Pine Editor'], ['zh-Hant', '產品', 'Pine編輯器']]) {
  test(`${lang}: Pine editor opens from the Products menu`, async () => {
    const page_ = toolbarPage({ products, entry });
    assert.equal(await clickPine(page_.document), 'clicked');
    assert.deepEqual(page_.clicked, ['products', 'editor']);
  });

  test(`${lang}: an open Products menu is not clicked closed`, async () => {
    const page_ = toolbarPage({ products, entry, alreadyOpen: true });
    assert.equal(await clickPine(page_.document), 'clicked');
    assert.deepEqual(page_.clicked, ['editor']);
  });

  test(`${lang}: a missing entry point is named`, async () => {
    const page_ = toolbarPage({ products, entry, pineEntry: false });
    assert.equal(await clickPine(page_.document), 'no-menu-entry');
    assert.deepEqual(page_.clicked, ['products', 'products']);
    assert.equal(clickPine({ querySelectorAll: () => [] }), 'no-button');
  });
}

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
    got = [];
    vm.runInNewContext(menuItemJS('saveScript', 'click'), menu(others.map(t => el(t, { onClick: () => got.push(t) }))));
    assert.deepEqual(got, []);
  });
}

for (const [lang, label] of [['en', 'Indicator'], ['zh-Hant', '指標']]) {
  test(`${lang}: the flyout entry is taken from the menu, not from the toolbar`, () => {
    const at = x => ({ ...el(label), getBoundingClientRect: () => ({ x, y: 0, width: 10, height: 10 }) });
    const toolbar = at(100), inMenu = at(500);
    const document = { querySelectorAll: sel => (sel.includes('menu-inner') ? [{ querySelectorAll: () => [inMenu] }] : [toolbar, inMenu]) };
    assert.equal(vm.runInNewContext(flyoutItemRectJS('indicator'), { document }).x, 505);
  });
}

// ── Editor state ──

// The three blank templates as the desktop app writes them (the © line carries the account name).
const HEADER = ['// This Pine Script® code is subject to the terms of the Mozilla Public License 2.0 at https://mozilla.org/MPL/2.0/', '// © someone', ''];
const TEMPLATES = {
  indicator: t => [...HEADER, '//@version=6', `indicator("${t}")`, 'plot(close)', ''].join('\n'),
  strategy: t => [...HEADER, '//@version=6', `strategy("${t}", overlay=true, fill_orders_on_standard_ohlc = true)`, '',
    'longCondition = ta.crossover(ta.sma(close, 14), ta.sma(close, 28))', 'if (longCondition)',
    '    strategy.entry("My Long Entry Id", strategy.long)', '',
    'shortCondition = ta.crossunder(ta.sma(close, 14), ta.sma(close, 28))', 'if (shortCondition)',
    '    strategy.entry("My Short Entry Id", strategy.short)', ''].join('\n'),
  library: () => [...HEADER, '//@version=6', '', '// @description TODO: add library description here', 'library("MyLibrary")', '',
    '// @function TODO: add function description here', '// @param x TODO: add parameter x description here',
    '// @returns TODO: add what function returns', 'export fun(float x) =>', '\t//TODO : add function body and return value here', '\tx', ''].join('\n'),
};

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

for (const [lang, untitled, names, unsavedVersion, tip] of [
  ['en', 'Untitled script', { indicator: 'My script', strategy: 'My strategy' }, 'Unsaved version', 'Select script version'],
  ['zh-Hant', '未命名腳本', { indicator: '我的腳本', strategy: '我的策略' }, '未儲存版本', '選擇版本'],
]) {
  for (const kind of ['indicator', 'strategy', 'library']) {
    test(`${lang}: the untouched ${kind} template is a blank script`, () => {
      for (const source of [TEMPLATES[kind](names[kind]), TEMPLATES[kind](names[kind]).replace(/\n/g, ' \r\n')]) {
        const s = editorState({ title: untitled, source });
        assert.deepEqual([s.is_untitled, s.pristine_template, s.unsaved], [true, true, false]);
        assertBufferReplaceable(s, { incomingTitle: 'Other' });
      }
    });
  }

  test(`${lang}: anything else is user work, however short`, () => {
    const { indicator, strategy } = names;
    for (const source of [
      `//@version=6\nindicator("${indicator}")\nplot(close)\nplot(open)`,
      `//@version=6\nindicator("${indicator}")\nplot(high)`,
      TEMPLATES.strategy(strategy).replace('My Long Entry Id', 'custom_long'),
      TEMPLATES.strategy(strategy).replace('14), ta', '13), ta'),
      TEMPLATES.strategy('Desk Levels'),
      TEMPLATES.library().replace('\tx', '\tx * 2'),
      '// © someone keeps notes here\n' + TEMPLATES.indicator(indicator),
    ]) {
      const s = editorState({ title: untitled, source });
      assert.deepEqual([s.pristine_template, s.unsaved], [false, true], source);
      assert.throws(() => assertBufferReplaceable(s, { incomingTitle: 'Incoming' }), /Refusing/);
    }
  });

  test(`${lang}: a modified saved script reports unsaved`, () => {
    const s = editorState({ title: 'Desk Levels', source: 'x', version: unsavedVersion, versionTip: tip });
    assert.deepEqual([s.version_label, s.unsaved], [unsavedVersion, true]);
  });

  const scriptIds = (list) => vm.runInNewContext(EDITOR_SCRIPT_IDS, {
    document: { querySelectorAll: () => [el(untitled)] }, fetch: async () => ({ ok: true, json: async () => list }),
  });

  test(`${lang}: layout safety: the untitled name with no saved script of that name is untitled`, async () => {
    assert.equal((await scriptIds([{ scriptName: 'Other', scriptIdPart: 'x' }])).untitled, true);
  });

  test(`${lang}: layout safety: a saved script called like the untitled one is checked as saved`, async () => {
    const got = await scriptIds([{ scriptName: untitled, scriptIdPart: 'saved-123' }]);
    assert.deepEqual([got.untitled, [...got.ids]], [undefined, ['saved-123']]);
  });
}

test('a title that only starts with the Chinese untitled name is not untitled', () => {
  assert.doesNotMatch('未命名腳本研究', re(UNTITLED_SOURCE));
});

test('an empty loaded layout ID falls back to the chart URL for protection', async () => {
  const gate = url => chartGate('chart_set_symbol', {}, {
    active: { follow: async () => {}, evaluate: async () => ({ url, uid: undefined, name: 'x', state: {} }), targetId: async () => 't', pin() {}, unpin() {} },
    root: stateDir,
  });
  await assert.rejects(gate('https://www.tradingview.com/chart/protected1/'), /PROTECTED_CHART_NEEDS_PERMISSION/);
  await gate('https://www.tradingview.com/chart/');
});

// The button sits inside the Pine dialog; one data-qa-id covers add and update.
function runPage({ button, inside = true }) {
  const box = { ...el(''), querySelectorAll: sel => (sel.includes('add-script-to-chart') && button.qa ? [button] : sel === 'button' ? [button] : []) };
  return { document: { querySelectorAll: sel => (sel === '[data-name="pine-dialog"]' && inside ? [box] : []) } };
}

test('the add-to-chart button is found by data-qa-id inside the Pine editor only', () => {
  const button = { ...el(''), qa: true };
  assert.equal(vm.runInNewContext(FIND_RUN_BUTTON, runPage({ button })).el, button);
  assert.equal(vm.runInNewContext(FIND_RUN_BUTTON, runPage({ button, inside: false })), null);
});

for (const [lang, add, not] of [['en', 'Add to chart', 'Do not add to chart'], ['zh-Hant', '新增到圖表', '不要新增到圖表']]) {
  test(`${lang}: older builds: the exact title inside the editor`, () => {
    const button = el('', { attrs: { title: add } });
    assert.equal(vm.runInNewContext(FIND_RUN_BUTTON, runPage({ button })).el, button);
    assert.equal(vm.runInNewContext(FIND_RUN_BUTTON, runPage({ button: el('', { attrs: { title: not } }) })), null);
  });
}

// ── Dialog clicks ──

// A dialog found by data-name, its buttons by data-qa-id.
function qaDialog(dataName, ids) {
  const clicked = [];
  const buttons = Object.fromEntries(ids.map(id => [`[data-qa-id="${id}"]`, el(id, { onClick: () => clicked.push(id) })]));
  const d = { ...el(''), querySelector: sel => buttons[sel] || null };
  const document = { querySelectorAll: sel => (sel === `[data-name="${dataName}"]` ? [d] : []) };
  return { clicked, run: expression => vm.runInNewContext(expression, { document }) };
}

test('the name dialog is confirmed by its save button', () => {
  const d = qaDialog('rename-dialog', ['save-btn', 'cancel-btn']);
  assert.equal(d.run(SAVE_DIALOG_JS()), 'ready');
  assert.equal(d.run(CONFIRM_SAVE_JS), true);
  assert.deepEqual(d.clicked, ['save-btn']);
  assert.equal(qaDialog('other', []).run(SAVE_DIALOG_JS()), 'none');
});

test('the unsaved-changes dialog: discard only with force, never the ok (save) button', () => {
  for (const [force, answer, button] of [[true, 'discarded', 'dontSave-btn'], [false, 'cancelled', 'cancel-btn']]) {
    const d = qaDialog('warning-dialog', ['dontSave-btn', 'ok-btn', 'cancel-btn']);
    assert.equal(d.run(UNSAVED_PROMPT_JS(force)), answer);
    assert.deepEqual(d.clicked, [button]);
  }
  const other = qaDialog('warning-dialog', ['ok-btn', 'cancel-btn']);
  assert.equal(other.run(UNSAVED_PROMPT_JS(true)), 'unidentified');
  assert.deepEqual(other.clicked, ['cancel-btn']);
});

test('a disabled add-to-chart button is present for selfcheck but not clickable', () => {
  const button = { ...el(''), qa: true, disabled: true };
  assert.equal(vm.runInNewContext(FIND_RUN_BUTTON, runPage({ button })), null);
  assert.equal(vm.runInNewContext(FIND_RUN_BUTTON_PRESENT, runPage({ button })).el, button);
});

test('a save in flight counts as unsaved; selfcheck accepts either save button', () => {
  assert.match(EDITOR_STATE_JS, /savePending \|\|/);
  assert.equal(PAGE_CHECKS.find(c => c.id === 'pine_save_button').selectors.length, 2);
});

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
    assert.match(c.save, re(exactSource('save', 'saveScript')));
    assert.doesNotMatch(c.saveLayout, re(exactSource('save', 'saveScript')));
    assert.match(c.discard, re(exactSource('discardAndOpen')));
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

// As on the desktop app: closed, one copy has no box and Monaco's overlay container is zero-sized;
// open, the real editor is in [data-name="pine-dialog"] inside #overlap-manager-root. The old
// bottom bar opens a shell: a visible Monaco without a script title.
function ghostPage({ open = false, shellOnly = false, clicks = [] } = {}) {
  const inRoot = s => (s === '#overlap-manager-root' ? {} : null);
  const hidden = el('', { visible: false });
  const overlay = { ...el(''), getBoundingClientRect: () => ({ width: 0, height: 0 }), closest: inRoot };
  const real = { ...el(''), closest: inRoot };
  const editors = [hidden, overlay, ...(open || shellOnly ? [real] : [])];
  const env = { editor: { getEditors: () => [{ getDomNode: () => (open || shellOnly ? real : hidden) }] } };
  for (const e of editors) e.__reactFiber$x = { memoizedProps: { value: { monacoEnv: env } } };
  const button = el('', { onClick: () => clicks.push('pine') });
  return { document: { querySelector: () => null, querySelectorAll: s => (s.includes('monaco-editor') ? editors
    : s === '[aria-label="Pine"]' ? [button] : s.includes('pine-script-title-button') && open ? [el('x')] : []) } };
}

test('a closed editor with leftover copies is not on screen, so it gets opened', () => {
  const clicks = [];
  const page_ = ghostPage({ clicks });
  assert.equal(vm.runInNewContext(FIND_MONACO, page_).onScreen, false);
  assert.equal(vm.runInNewContext(CLICK_PINE_BUTTON, page_), 'clicked');
  assert.deepEqual(clicks, ['pine']);
  assert.equal(page_.document.querySelectorAll('.monaco-editor').some(vm.runInNewContext(`(${ON_SCREEN_JS})`)), false);
});

test('an open editor inside #overlap-manager-root counts and is not clicked closed', () => {
  const clicks = [];
  const page_ = ghostPage({ open: true, clicks });
  assert.equal(vm.runInNewContext(FIND_MONACO, page_).onScreen, true);
  assert.equal(vm.runInNewContext(CLICK_PINE_BUTTON, page_), 'open');
  assert.deepEqual(clicks, []);
});

test('the empty shell without a script title is not an open editor', () => {
  assert.equal(vm.runInNewContext(CLICK_PINE_BUTTON, ghostPage({ shellOnly: true })), 'clicked');
});

test('selfcheck reports the Pine checks as unknown with only leftover copies', () => {
  const { document } = ghostPage();
  const got = vm.runInNewContext(pageProbe(PAGE_CHECKS), { document: { ...document, documentElement: { lang: 'zh-TW' } }, window: {} });
  for (const id of ['pine_title', 'pine_save_button', 'pine_run_button', 'pine_version']) assert.equal(got.checks[id], 'closed', id);
});

test('selfcheck: only an untitled script may lack the version selector', async () => {
  for (const [untitled, status] of [[true, 'unknown'], [false, 'missing']]) {
    const page_ = { ...allFound(), untitled };
    page_.checks.pine_version = 'missing';
    const r = await selfcheck({ _deps: { evaluate: async () => page_, probeShell: shell, probeLanding: noLanding } });
    assert.equal(r.checks.find(c => c.id === 'pine_version').status, status);
  }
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
const desktop = (active, pages, others = active?.chart_tabs === 1 ? [] : [{ layout: 'Elsewhere', symbol: 'ELSE' }]) => startFakeCdp({
  targets: [...Object.keys(pages).map(id => ({ id, url: `https://www.tradingview.com/chart/${id}/` })), { id: 'shell', url: 'file:///window/index.html' }],
  respond: (e, target) => (target === 'shell' ? (e.includes('.tab.active') && active ? tabBar(e, [active, ...others]) : null)
    : e.includes('api.layoutName') ? pages[target] : e.includes('setSymbol') ? {} : undefined),
});
/** Runs the real tab-bar expression over fake tabs; the first one is active. */
function tabBar(expression, entries) {
  const tabs = entries.map(({ layout, symbol }) => {
    const parts = { '.layout-name': layout && { textContent: `/ ${layout}` }, '.symbol': symbol && { textContent: symbol } };
    return { id: 't', querySelector: sel => sel.split(', ').map(k => parts[k]).find(Boolean) || null };
  });
  return vm.runInNewContext(expression, { document: { querySelector: () => tabs[0], querySelectorAll: () => tabs } });
}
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

test('no chart page: the error names host:port and suggests TV_CDP_PORT', async () => {
  const fake = await startFakeCdp({ targets: [{ id: 'other', url: 'https://example.com/' }] });
  try {
    const r = await runCli(['status'], fake.port);
    assert.equal(r.code, 2, r.stderr);
    const out = JSON.parse(r.stderr);
    assert.equal(out.success, false);
    assert.ok(out.error.includes(`at 127.0.0.1:${fake.port}.`), out.error);
    assert.match(out.error, /set TV_CDP_PORT.*可能連到別的瀏覽器，用 TV_CDP_PORT 指定/);
    assert.equal(fake.log.some(l => l.kind === 'cdp'), false);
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

// STL runs `symbol` and `alert create` every morning: the active-tab check must not get in the way.
for (const [name, active, pages] of [
  ['only one chart tab, even with a name no page has', { layout: 'Not loaded', symbol: 'VRSN', chart_tabs: 1 }, { p1: PAGES.p1 }],
  ['the tab bar cannot be read', null, PAGES],
  ['the tab bar shows no layout name yet and one page has the symbol', { layout: null, symbol: 'VRSN' }, { p1: PAGES.p1, p2: { layout: 'AI 回測', symbol: 'NASDAQ:AAPL' } }],
]) {
  test(`the CLI is not blocked when ${name}`, async () => {
    const fake = await desktop(active, pages);
    try {
      const r = await runCli(['symbol', 'AAPL'], fake.port);
      assert.doesNotMatch(r.stderr, /ACTIVE_TAB_UNIDENTIFIED/);
      assert.ok(fake.log.some(l => l.kind === 'evaluate' && l.expression.includes('setSymbol')));
    } finally { await fake.close(); }
  });
}

test('alert create is never held up by the active-tab check', async () => {
  const fake = await desktop({ layout: 'Not loaded', symbol: 'VRSN' }, PAGES);
  try {
    const r = await runCli(['alert', 'create', '--price', '1', '--condition', 'crossing'], fake.port);
    assert.doesNotMatch(r.stderr, /ACTIVE_TAB_UNIDENTIFIED/);
    assert.ok(fake.log.some(l => l.kind === 'evaluate' && l.expression.includes('create_alert')));
  } finally { await fake.close(); }
});

// ── Pine editor commands against a fake page ──

/** `page` answers the expressions `pine compile` sends; `studies` is consumed one per read. */
const pineFake = ({ button = 'Add to chart', studies = [[]], way = 'no-button', ready = true, markers = [] } = {}) => startFakeCdp({
  respond: (e) => {
    if (e.includes("return 'no-button'")) return way;
    if (e.includes('found.el.click')) return button;
    if (e.includes('sig: JSON.stringify')) return studies.length > 1 ? studies.shift() : studies[0];
    if (e.includes('pristine_template')) return { script_title: 'Mine' };
    if (e.includes('getModelMarkers')) return markers;
    if (e.includes('return !!(m && m.onScreen)')) return ready;
    if (e.includes('activateScriptEditorTab')) return false;
    return undefined;
  },
});

test('compile reports an updated study even though the count does not change', async () => {
  const fake = await pineFake({ studies: [[{ id: 'a', name: 'Mine', sig: '1' }], [{ id: 'a', name: 'Mine', sig: '2' }]] });
  try {
    const r = await runCli(['pine', 'compile'], fake.port);
    const out = JSON.parse(r.stdout);
    assert.deepEqual([out.success, out.study_added, out.study_updated], [true, false, true]);
  } finally { await fake.close(); }
});

test('compile fails, without a keyboard shortcut, when the button never appears', async () => {
  const fake = await pineFake({ button: null });
  try {
    const r = await runCli(['pine', 'compile'], fake.port);
    const out = JSON.parse(r.stdout);
    assert.deepEqual([out.success, out.button_clicked], [false, null]);
    assert.match(out.error, /did not appear/);
    assert.equal(fake.log.some(l => l.kind === 'cdp' && l.method.startsWith('Input.')), false);
  } finally { await fake.close(); }
});

test('with no way to open the Pine editor the error names what is missing, at once', async () => {
  const fake = await pineFake({ ready: false });
  try {
    const started = Date.now();
    const r = await runCli(['pine', 'state'], fake.port);
    assert.match(r.stderr, /neither the Pine button nor the Products button/);
    assert.ok(Date.now() - started < 8000);
  } finally { await fake.close(); }
});

// ── Switching scripts with unsaved work, and the first save ──

/** Editor that switches only once the unsaved-changes dialog is answered. */
function switchFake({ title, saved = [], clean = false, readThrows = false } = {}) {
  const work = { editor_found: true, title, is_untitled: title === 'Untitled script', unsaved: !clean, pristine_template: false, line_count: 5 };
  let state = work, warning = false, rename = false;
  const answers = [];
  const source = '//@version=6\nindicator("Other")';
  return { answers, start: () => startFakeCdp({ respond: (e) => {
    if (e.includes('return !!(m && m.onScreen)')) return true;
    if (e.includes('pristine_template')) return readThrows && rename ? { __throws: 'scripted read failure' } : state;
    const prompt = e.match(/var b = (true|false) \?/);
    if (prompt) {
      if (!warning) return null;
      warning = false;
      const discard = prompt[1] === 'true';
      answers.push(discard ? 'discard' : 'cancel');
      if (discard) state = saved.length ? { ...work, title: 'Other', is_untitled: false, unsaved: false } : { ...work, title: 'Untitled script', is_untitled: true, unsaved: false, pristine_template: true };
      return discard ? 'discarded' : 'cancelled';
    }
    if (e.includes('warning-dialog')) return warning;
    if (e.includes('data-qa-id="save-btn"')) return true;
    if (e.includes('data-qa-id="cancel-btn"')) { const was = rename; rename = false; if (was) answers.push('cancel-name'); return was; }
    if (e.includes('rename-dialog')) return e.startsWith('!!') ? rename : rename ? 'ready' : 'none';
    if (e.includes('pine-script-save-button')) { rename = true; return true; }
    if (e.includes('rows[0].parentElement.click')) { warning = true; return true; }
    if (e.includes('pine-facade/list')) return { scripts: saved };
    if (e.includes('pine-facade/get')) return { source };
    if (e.includes('getValue')) return source;
    if (e.includes('roots[r]')) { warning = true; return { x: 1, y: 1 }; }
    if (e.includes('return { x: r.x')) return { x: 1, y: 1 };
    return true;
  } }) };
}

for (const title of ['Untitled script', 'Desk Levels']) {
  test(`pine new --force discards unsaved work in ${title} through the dialog`, async () => {
    const page_ = switchFake({ title });
    const fake = await page_.start();
    try {
      const r = await runCli(['pine', 'new', 'indicator', '--force'], fake.port);
      assert.equal(JSON.parse(r.stdout).success, true, r.stderr);
      assert.deepEqual(page_.answers, ['discard']);
    } finally { await fake.close(); }
  });

  test(`pine open --force discards unsaved work in ${title} through the dialog`, async () => {
    const page_ = switchFake({ title, saved: [{ id: 'USER;1', name: 'Other', version: '1' }] });
    const fake = await page_.start();
    try {
      const r = await runCli(['pine', 'open', 'Other', '--force'], fake.port);
      assert.equal(JSON.parse(r.stdout).success, true, r.stderr);
      assert.deepEqual(page_.answers, ['discard']);
    } finally { await fake.close(); }
  });
}

test('a first save that does not register cancels the name dialog', async () => {
  const page_ = switchFake({ title: 'Untitled script' });
  const fake = await page_.start();
  try {
    const out = JSON.parse((await runCli(['pine', 'save'], fake.port)).stdout);
    assert.equal(out.success, false);
    assert.match(out.error, /cancelled/);
    assert.deepEqual(page_.answers, ['cancel-name']);
  } finally { await fake.close(); }
});

for (const [name, args] of [['new', ['pine', 'new', 'indicator']], ['open', ['pine', 'open', 'Other']]]) {
  test(`pine ${name} without --force cancels the unsaved-changes dialog and reports it`, async () => {
    // TradingView asks although the editor state read as clean.
    const page_ = switchFake({ title: 'Desk Levels', clean: true, saved: [{ id: 'USER;1', name: 'Other', version: '1' }] });
    const fake = await page_.start();
    try {
      const r = await runCli(args, fake.port);
      assert.match(r.stderr + r.stdout, /Cancelled; nothing was changed/);
      assert.deepEqual(page_.answers, ['cancel']);
    } finally { await fake.close(); }
  });
}

// ── Second review: the reported counter-examples ──

for (const [name, active, pages, others] of [
  ['two unnamed tabs show the same symbol', { layout: null, symbol: 'VRSN' }, PAGES, [{ layout: null, symbol: 'VRSN' }]],
  ['a same-named tab cannot be read', { layout: 'IanHWorkspace', symbol: 'VRSN' }, { p1: PAGES.p1, p2: null }, [{ layout: 'IanHWorkspace', symbol: 'VRSN' }]],
  ['the active tab shows neither name nor symbol', { layout: null, symbol: null }, PAGES, [PAGES.p1, PAGES.p2]],
]) {
  test(`the CLI changes nothing when ${name}`, async () => {
    const fake = await desktop(active, pages, others);
    try {
      const r = await runCli(['symbol', 'AAPL'], fake.port);
      assert.match(r.stderr, /ACTIVE_TAB_UNIDENTIFIED/);
      assert.equal(fake.log.some(l => l.kind === 'evaluate' && l.expression.includes('setSymbol')), false);
    } finally { await fake.close(); }
  });
}

test('alert create --symbol is not held up by two indistinguishable tabs', async () => {
  const fake = await desktop({ layout: null, symbol: 'VRSN' }, PAGES);
  try {
    const r = await runCli(['alert', 'create', '--price', '1', '--condition', 'crossing', '--symbol', 'NASDAQ:VRSN'], fake.port);
    assert.doesNotMatch(r.stderr + r.stdout, /ACTIVE_TAB_UNIDENTIFIED/);
  } finally { await fake.close(); }
});

for (const [kind, other] of [['indicator', '我的策略'], ['indicator', 'My strategy'], ['strategy', '我的腳本'], ['strategy', 'My script']]) {
  test(`a ${kind} template titled ${other} is user work`, () => {
    const s = editorState({ title: '未命名腳本', source: TEMPLATES[kind](other) });
    assert.deepEqual([s.pristine_template, s.unsaved], [false, true]);
  });
}

const study = (id, name, sig = '1') => ({ id, name, sig });
for (const [name, opts, expected] of [
  ['no study appears or changes', { studies: [[study('a', 'Mine')]] }, [false, false, false]],
  ['the studies cannot be read', { studies: [null] }, [false, null, null]],
  ['there is a compile error', { markers: [{ severity: 8, message: 'bad' }], studies: [[], [study('a', 'Mine')]] }, [false, true, false]],
  ['a study appears, whatever its name', { studies: [[], [study('a', 'DB')]] }, [true, true, false]],
]) {
  for (const command of ['compile', 'raw-compile']) {
    test(`pine ${command} when ${name}`, async () => {
      const fake = await pineFake({ ...opts, studies: [...opts.studies] });
      try {
        const out = JSON.parse((await runCli(['pine', command], fake.port)).stdout);
        assert.deepEqual([out.success, out.study_added, out.study_updated], expected);
        assert.deepEqual(out.studies_added, expected[1] === null ? null : expected[1] ? [opts.studies.at(-1)[0].name] : []);
        if (!out.success) assert.ok(out.has_errors ? out.errors.length : /無法確認/.test(out.error));
      } finally { await fake.close(); }
    });
  }
}

// The old bottom bar's shell: a visible Monaco, no script title.
const shellEval = expression => vm.runInNewContext(expression, ghostPage({ shellOnly: true }));

test('the empty shell is not open for the panel tools', async () => {
  assert.equal(shellEval(EDITOR_READY_JS), false);
  const fake = await startFakeCdp({ respond: e => (e.includes("return 'no-button'") ? 'no-button' : e.includes('activateScriptEditorTab') ? false : e.trim() === EDITOR_READY_JS.trim() ? false : undefined) });
  try {
    const r = await runCli(['ui', 'panel', 'pine-editor', 'toggle'], fake.port);
    assert.equal(fake.log.some(l => l.kind === 'evaluate' && l.expression.includes('hideWidget')), false, r.stdout);
    assert.match(r.stderr + r.stdout, /Could not open Pine Editor/);
  } finally { await fake.close(); }
});

for (const [name, opts, open] of [['the empty shell', { shellOnly: true }, false], ['a ready editor', { open: true }, true]]) {
  test(`ui-state reports Pine ${open ? 'open' : 'closed'} for ${name}`, async () => {
    const fake = await startFakeCdp();
    try {
      await runCli(['ui-state'], fake.port);
      const { expression } = fake.log.find(l => l.kind === 'evaluate' && l.expression.includes('ui.pine_editor'));
      assert.equal(vm.runInNewContext(expression, ghostPage(opts)).pine_editor.open, open);
    } finally { await fake.close(); }
  });
}

// ── Third review: the reported counter-examples ──

for (const [name, active, pages, others] of [
  ['one of two same-named tabs has no page', { layout: 'One', symbol: 'AAPL' }, { p0: { layout: 'One', symbol: 'NASDAQ:AAPL' } }, [{ layout: 'One', symbol: 'AAPL' }]],
  ['only a same-named page with another symbol is loaded', { layout: 'One', symbol: 'AAPL' }, { p0: { layout: 'One', symbol: 'NASDAQ:MSFT' } }, [{ layout: 'One', symbol: 'MSFT' }]],
  ['the active tab matches no page', { layout: 'Two', symbol: 'AAPL' },
    { p0: { layout: 'One', symbol: 'NASDAQ:AAPL' }, p1: { layout: 'Three', symbol: 'NASDAQ:AAPL' } }],
]) {
  test(`the CLI changes nothing when ${name}`, async () => {
    const fake = await desktop(active, pages, others);
    try {
      const r = await runCli(['symbol', 'MSFT'], fake.port);
      assert.match(r.stderr, /ACTIVE_TAB_UNIDENTIFIED/);
      assert.equal(fake.log.some(l => l.kind === 'evaluate' && l.expression.includes('setSymbol')), false);
    } finally { await fake.close(); }
  });
}

test('a chart tab without a symbol element is still counted and can be a twin', async () => {
  const fake = await desktop({ layout: 'AI 回測', symbol: 'VRSN' }, PAGES, [{ layout: 'AI 回測', symbol: null }, { layout: null, symbol: null }]);
  try {
    const r = await runCli(['symbol', 'AAPL'], fake.port);
    assert.match(r.stderr, /ACTIVE_TAB_UNIDENTIFIED/);
  } finally { await fake.close(); }
});

for (const source of [TEMPLATES.indicator('TITLE'), TEMPLATES.strategy('TITLE')]) {
  test(`a script really titled "TITLE" is user work: ${source.match(/^(\w+)\(/m)[1]}`, () => {
    const s = editorState({ title: 'Untitled script', source });
    assert.deepEqual([s.pristine_template, s.unsaved], [false, true]);
  });
}

test('a first save whose read throws still cancels the name dialog', async () => {
  const page_ = switchFake({ title: 'Untitled script', readThrows: true });
  const fake = await page_.start();
  try {
    const r = await runCli(['pine', 'save', '--name', 'Desk'], fake.port);
    assert.match(r.stderr + r.stdout, /scripted read failure/);
    assert.deepEqual(page_.answers, ['cancel-name']);
  } finally { await fake.close(); }
});

test('an unloaded other tab does not stop a change on the active one', async () => {
  const fake = await desktop({ layout: 'IanHWorkspace', symbol: 'VRSN' }, { p1: PAGES.p1 }, [{ layout: 'AI 回測', symbol: 'VRSN' }]);
  try {
    const r = await runCli(['symbol', 'AAPL'], fake.port);
    assert.doesNotMatch(r.stderr, /ACTIVE_TAB_UNIDENTIFIED/);
    assert.ok(fake.log.some(l => l.kind === 'evaluate' && l.expression.includes('setSymbol')));
  } finally { await fake.close(); }
});

// ── Fourth review: the tab bar updates later than the page ──

test('a symbol change is checked once, before the write, not again while the tab bar lags', async () => {
  let fake;
  const wrote = () => fake.log.some(l => l.kind === 'evaluate' && l.expression.includes('setSymbol'));
  const page_ = { layout: 'Two', get symbol() { return wrote() ? 'NASDAQ:MSFT' : 'NASDAQ:AAPL'; } };
  // The tab bar keeps showing AAPL for the whole command.
  fake = await desktop({ layout: 'Two', symbol: 'AAPL' }, { p1: page_ });
  try {
    const r = await runCli(['symbol', 'MSFT'], fake.port);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(fake.log.filter(l => l.kind === 'evaluate' && l.expression.includes('setSymbol')).length, 1);
    assert.equal(fake.log.filter(l => l.kind === 'evaluate' && l.expression.includes('.tab.active') && l.expression.includes('twins')).length, 1);
  } finally { await fake.close(); }
});

test('every MCP tool call is checked again', async () => {
  let checks = 0;
  const active = { follow: async () => {}, confirm: async () => { checks++; }, evaluate: async () => ({ url: 'https://www.tradingview.com/chart/free1/', uid: 'free1', name: 'x', state: {} }), targetId: async () => 't', pin() {}, unpin() {} };
  for (const want of [1, 2]) {
    await chartGate('chart_set_symbol', {}, { active, root: stateDir });
    assert.equal(checks, want);
  }
});
