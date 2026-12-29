/**
 * Every piece of TradingView interface text the code matches on, in one place.
 *
 * `en` is English, `zhHant` Traditional Chinese, `zhHans` Simplified Chinese (only the words the
 * project already had). Traditional Chinese comes from TradingView's own translations (the web
 * app's strings and the desktop app's new-tab page): do not translate or guess new words.
 * Words marked UNVERIFIED have no translation there; check them on a live Chinese UI.
 *
 * Prefer language-independent selectors (data-name, data-qa-id, class) and use these words only
 * where TradingView offers nothing else.
 */

export const LABELS = Object.freeze({
  // Desktop new-tab page and tab bar
  newTab:          { en: ['New tab'], zhHant: ['新頁籤', '新分頁'], zhHans: ['新标签页', '新页面'] },
  newLayoutName:   { en: ['My layout'], zhHant: ['我的版面'] },
  create:          { en: ['Create'], zhHant: ['建立', '創建'] },

  // Side toolbar
  pine:            { en: ['Pine'], zhHant: ['Pine'] },
  products:        { en: ['Products'], zhHant: ['產品'] },
  pineEditor:      { en: ['Pine Editor'], zhHant: ['Pine編輯器'] },
  watchlist:       { en: ['Watchlist', 'Watchlist, details, and news'], zhHant: ['觀察清單', '觀察清單、詳情和新聞'] },
  alerts:          { en: ['Alerts'], zhHant: ['快訊'] },
  tradingPanel:    { en: ['Trading Panel'], zhHant: ['交易面板'] },
  tradingText:     { en: ['Trading Panel'], zhHant: ['交易'] },
  addSymbol:       { en: ['Add symbol'], zhHant: ['新增商品'] },

  // Pine editor title menu
  createNew:       { en: ['Create new'], zhHant: ['建立新的'] },
  indicator:       { en: ['Indicator'], zhHant: ['指標'] },
  strategy:        { en: ['Strategy'], zhHant: ['策略'] },
  library:         { en: ['Library'], zhHant: ['腳本庫'] },
  saveScript:      { en: ['Save script'], zhHant: ['儲存腳本'] },
  openScript:      { en: ['Open script'], zhHant: ['開啟腳本'] },

  // Pine editor state and buttons
  untitledScript:  { en: ['Untitled script'], zhHant: ['未命名腳本'] },
  myScript:        { en: ['My script'], zhHant: ['我的腳本'] },
  myStrategy:      { en: ['My strategy'], zhHant: ['我的策略'] },
  myLibrary:       { en: ['MyLibrary'], zhHant: [] }, // UNVERIFIED
  selectVersion:   { en: ['Select script version'], zhHant: ['選擇版本'] },
  unsavedVersion:  { en: ['Unsaved version'], zhHant: ['未儲存版本'], zhHans: ['未保存的版本'] },
  addToChart:      { en: ['Add to chart'], zhHant: ['新增到圖表'], zhHans: ['添加至图表', '新增到图'] },
  updateOnChart:   { en: ['Update on chart'], zhHant: ['圖表更新'], zhHans: ['更新到图表', '更新至图表'] },
  saveAndAddToChart: { en: ['Save and add to chart'], zhHant: [] }, // UNVERIFIED
  saveAndAdd:      { en: ['Save and add'], zhHant: ['儲存並新增'], zhHans: ['保存并添加'] }, // zhHant UNVERIFIED
  save:            { en: ['Save'], zhHant: ['儲存'], zhHans: ['保存'] },
  saved:           { en: ['Saved'], zhHant: ['已儲存'], zhHans: ['已保存'] },
  publishScript:   { en: ['Publish script'], zhHant: ['發表腳本'], zhHans: ['发布脚本'] },
  errorWord:       { en: ['error'], zhHant: ['錯誤'], zhHans: ['错误'] },
  compileWord:     { en: ['compil'], zhHant: ['編譯'] },

  // Dialogs
  openMyScript:    { en: ['Open my script'], zhHant: [] }, // UNVERIFIED (found by data-name first)
  ok:              { en: ['OK'], zhHant: ['確認'] },
  closeMenu:       { en: ['close menu'], zhHant: [] }, // UNVERIFIED (found by data-qa-id first)
  unsavedPrompt:   { en: ['unsaved', 'save changes', 'not saved'], zhHant: ['未儲存', '是否儲存', '儲存變更'] },
  dontSave:        { en: ["Don't save", 'Don’t save', 'Dont save', 'Discard', 'Discard changes', 'No'], zhHant: ['不儲存', '捨棄', '放棄更改', '否'] },
  discardAndOpen:  { en: ['Open anyway', "Don't save", 'Don’t save', 'Discard', 'Discard changes'],
    zhHant: ['不儲存', '捨棄', '放棄更改', '放棄', '仍然開啟'], zhHans: ['不保存', '放弃', '仍然打开'] }, // 仍然開啟 UNVERIFIED
  saveBeforeAdding: { en: ['Save this script before adding?'], zhHant: ['新增前是否儲存此腳本？'] },

  // Indicators dialog section headings
  technicals:      { en: ['Technicals'], zhHant: ['技術指標', '技術'] },
  community:       { en: ['Community'], zhHant: ['社群'] },
  financials:      { en: ['Financials'], zhHant: ['財務數據', '財務'] },
  myScripts:       { en: ['My scripts'], zhHant: [] }, // UNVERIFIED
});

/** All spellings of the given labels, every language. */
export const words = (...keys) => keys.flatMap(k => [...LABELS[k].en, ...LABELS[k].zhHant, ...(LABELS[k].zhHans || [])]);

export const escapeRe = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const alternation = list => list.map(escapeRe).join('|');

/** Source of a regex matching the whole text (use with the 'i' flag). */
export const exactSource = (...keys) => `^(?:${alternation(words(...keys))})$`;

/** Source of a regex matching any of the words anywhere (for free text such as dialog bodies). */
export const containsSource = (...keys) => `(?:${alternation(words(...keys))})`;

/** A menu row: the label, optionally followed by an ellipsis and a keyboard shortcut. */
export const menuSource = (...keys) =>
  `^(?:${alternation(words(...keys))})(?:…|\\.\\.\\.)?(?:\\s*(?:[⌘⌃⌥⇧]|Ctrl|Alt|Shift).*)?$`;

/**
 * The untitled buffer's title. English keeps the prefix match it always had; Chinese must be the
 * whole title, so a saved script whose name merely starts with it is still treated as saved.
 */
export const UNTITLED_SOURCE = `^(?:${alternation(LABELS.untitledScript.en)}|(?:${alternation(LABELS.untitledScript.zhHant)})$)`;

export const isUntitledTitle = title => new RegExp(UNTITLED_SOURCE, 'i').test(title || '');

/** Default titles of TradingView's blank Pine templates. */
export const DEFAULT_SCRIPT_TITLES = Object.freeze(words('myScript', 'myStrategy', 'myLibrary'));

/** Section heading spellings for a user-supplied Indicators dialog section name, lower-cased. */
export function sectionAliases(section) {
  const want = String(section).trim().toLowerCase();
  const key = ['technicals', 'community', 'financials', 'myScripts'].find(k => words(k).some(w => w.toLowerCase() === want));
  return key ? words(key).map(w => w.toLowerCase()) : [want];
}
