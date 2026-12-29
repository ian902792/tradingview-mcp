/**
 * Read-only self check (`tv selfcheck`): is every interface element the features need still there,
 * in this interface language? It only queries the page: no clicks, no typing, no panels opened or
 * closed. An element that is only on screen while something is open is reported as "unknown",
 * never as found.
 */
import { evaluate } from '../connection.js';
import { words, containsSource, exactSource, UNTITLED_SOURCE } from './labels.js';
import { FIND_RUN_BUTTON_PRESENT, ON_SCREEN_JS } from './pine.js';
import { WL_BUTTON_JS } from './watchlist.js';
import { probeShell, probeLanding } from './tab.js';

const aria = (key, tag = '') => words(key).map(w => `${tag}[aria-label="${w}"]`);
const EDITOR = '.monaco-editor.pine-editor-monaco';
const PINE_CLOSED = 'Pine 編輯器沒有開著';

// container: the check is only meaningful while that element is visible, otherwise "unknown".
export const PAGE_CHECKS = [
  { id: 'pine_open_button', feature: '開啟 Pine 編輯器',
    selectors: [...aria('pine'), '[data-name="pine-dialog-button"]', ...aria('products', 'button')] },
  { id: 'pine_title', feature: 'Pine 腳本標題與選單', container: EDITOR, closed: PINE_CLOSED,
    selectors: ['[data-qa-id="pine-script-title-button"]'] },
  { id: 'pine_save_button', feature: 'Pine 儲存狀態', container: EDITOR, closed: PINE_CLOSED,
    selectors: ['[data-qa-id="pine-script-save-button"]', '[data-qa-id="pine-script-save-pending-button"]'] },
  { id: 'pine_run_button', feature: 'Pine 新增到圖表／圖表更新', container: EDITOR, closed: PINE_CLOSED, find: FIND_RUN_BUTTON_PRESENT },
  // Saved scripts only; an untitled script has no version selector.
  { id: 'pine_version', feature: 'Pine 版本選單', container: EDITOR, closed: PINE_CLOSED, untitledOnly: '未命名腳本本來就沒有版本選單',
    selectors: ['button', '[class*="button"]'], attr: ['data-tooltip', 'title'], pattern: containsSource('selectVersion') },
  { id: 'indicators_button', feature: '指標搜尋與新增', selectors: ['[data-name="open-indicators-dialog"]'] },
  { id: 'watchlist_button', feature: '觀察清單', find: WL_BUTTON_JS },
  { id: 'watchlist_add_symbol', feature: '觀察清單新增商品', container: '[class*="layout__area--right"] [data-symbol-full]', closed: '觀察清單面板沒有開著',
    selectors: ['[data-name="add-symbol-button"]', ...aria('addSymbol')] },
  { id: 'alerts_button', feature: '快訊面板', selectors: ['[data-name="alerts"]', '[data-name="alerts-button"]', ...aria('alerts')] },
  { id: 'trading_button', feature: '交易面板', selectors: ['[data-name="trading"]', '[data-name="trading-button"]', ...aria('tradingPanel')],
    textSelectors: 'button, [role="button"]', pattern: exactSource('tradingText') },
  { id: 'fullscreen_button', feature: '全螢幕', optional: '找不到全螢幕按鈕；桌面版的上方工具列可能本來就沒有', selectors: ['[data-name="header-toolbar-fullscreen"]'] },
];

// Only visible after a click, which this command never does.
const NEEDS_CLICK = [
  ['pine_products_menu', '「產品」選單裡的 Pine 編輯器', '要打開「產品」選單才看得到'],
  ['pine_title_menu', 'Pine 選單：建立新的／儲存腳本／開啟腳本', '要打開腳本標題選單才看得到'],
  ['pine_dialogs', 'Pine 儲存／開啟腳本／放棄變更對話框', '對話框出現時才看得到'],
  ['new_layout_dialog', '新版面對話框（名稱欄位、建立鈕）', '要在新分頁頁面按「建立新版面」才看得到'],
  ['indicators_dialog', '指標對話框與分類標題', '要打開指標對話框才看得到'],
];

/** Page expression: status of each check. Queries only. */
export const pageProbe = (checks) => `
  (function() {
    var visible = function(e) { return !!e && e.getClientRects().length > 0; };
    var onScreen = ${ON_SCREEN_JS};
    var all = function(sel) { return Array.prototype.slice.call(document.querySelectorAll(sel)); };
    var run = {
      ${checks.map(c => `${JSON.stringify(c.id)}: function() {
        ${c.container ? `if (!all(${JSON.stringify(c.container)}).some(onScreen)) return 'closed';` : ''}
        ${c.find ? `var hit = ${c.find}; return visible(hit && (hit.el || hit)) ? 'found' : 'missing';`
          : `var els = all(${JSON.stringify((c.selectors || []).join(', '))}).filter(visible);
        ${c.attr ? `var re = new RegExp(${JSON.stringify(c.pattern)}, 'i');
        els = els.filter(function(e) { return ${JSON.stringify(c.attr)}.some(function(a) { return re.test(e.getAttribute(a) || ''); }); });` : ''}
        ${c.textSelectors ? `var tre = new RegExp(${JSON.stringify(c.pattern)}, 'i');
        if (!els.length) els = all(${JSON.stringify(c.textSelectors)}).filter(function(e) { return visible(e) && tre.test((e.textContent || '').trim()); });` : ''}
        return els.length ? 'found' : 'missing';`}
      }`).join(',\n      ')}
    };
    var out = {};
    Object.keys(run).forEach(function(k) { try { out[k] = run[k](); } catch (e) { out[k] = 'missing'; } });
    var api = window.TradingViewApi;
    var chartApi = false;
    try { chartApi = !!api._activeChartWidgetWV.value(); } catch (e) { /* not available */ }
    var title = all('[data-qa-id="pine-script-title-button"]').filter(onScreen)[0];
    var untitled = !!title && new RegExp(${JSON.stringify(UNTITLED_SOURCE)}, 'i').test((title.textContent || '').trim());
    return { lang: document.documentElement.lang || null, chart_api: chartApi, untitled: untitled, checks: out };
  })()
`;

export function languageOf(lang) {
  const l = String(lang || '').toLowerCase();
  if (/^zh[-_]?(tw|hk|mo|hant)/.test(l)) return 'zh-Hant';
  if (l.startsWith('zh')) return 'zh-Hans';
  if (l.startsWith('en')) return 'en';
  return 'unknown';
}

const FOUND = 'found', MISSING = 'missing', UNKNOWN = 'unknown';
const NOTES = { found: '找得到', missing: '找不到', unknown: '無法判斷' };

export async function selfcheck({ _deps } = {}) {
  const run = _deps?.evaluate || evaluate;
  const shellProbe = _deps?.probeShell || probeShell;
  const landingProbe = _deps?.probeLanding || probeLanding;

  const page = await run(pageProbe(PAGE_CHECKS));
  if (!page) throw new Error('The chart page returned nothing; selfcheck could not run.');
  const checks = [];
  const add = (id, feature, status, reason) => checks.push({ id, feature, status, result: NOTES[status], ...(reason ? { reason } : {}) });

  add('chart_api', '圖表內部 API', page.chart_api ? FOUND : MISSING);
  for (const c of PAGE_CHECKS) {
    const got = page.checks?.[c.id];
    if (got === 'closed') add(c.id, c.feature, UNKNOWN, c.closed);
    else if (got === FOUND) add(c.id, c.feature, FOUND);
    else if (c.optional) add(c.id, c.feature, UNKNOWN, c.optional);
    else if (c.untitledOnly && page.untitled) add(c.id, c.feature, UNKNOWN, c.untitledOnly);
    else add(c.id, c.feature, MISSING);
  }

  let shell = null;
  try { shell = await shellProbe(); } catch { /* reported below */ }
  add('tab_bar', '分頁列', shell?.tabs > 0 ? FOUND : MISSING);
  add('new_tab_button', '開新分頁', shell?.new_tab_button ? FOUND : MISSING);

  let landing;
  try { landing = await landingProbe(); } catch { landing = undefined; }
  for (const [id, feature, key] of [['new_layout_button', '新分頁頁面：建立新版面', 'create_button'], ['layout_list', '新分頁頁面：版面清單', 'layout_list']]) {
    if (!landing) add(id, feature, UNKNOWN, landing === null ? '沒有開著的新分頁頁面' : '新分頁頁面讀不到');
    else add(id, feature, landing[key] ? FOUND : MISSING);
  }
  for (const [id, feature, reason] of NEEDS_CLICK) add(id, feature, UNKNOWN, reason);

  const count = s => checks.filter(c => c.status === s).length;
  return {
    success: count(MISSING) === 0,
    language: languageOf(page.lang),
    page_lang: page.lang,
    found: count(FOUND),
    missing: count(MISSING),
    unknown: count(UNKNOWN),
    note: '「無法判斷」代表目前畫面看不到該元素，沒有被檢查過。',
    checks,
  };
}
