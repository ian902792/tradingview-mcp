/**
 * Core Pine Script logic — shared between MCP tools and CLI.
 * All functions accept plain options objects and return plain JS objects.
 * They throw on error (callers catch and format).
 */
import { evaluate, evaluateAsync, getClient } from '../connection.js';
import { LABELS, words, exactSource, containsSource, menuSource, UNTITLED_SOURCE, DEFAULT_SCRIPT_TITLES } from './labels.js';

// Is an element really on screen? A closed Pine editor leaves copies behind with no box, or a
// zero-sized one. (The real editor lives in #overlap-manager-root, so position says nothing.)
export const ON_SCREEN_JS = `function(e) {
  if (!e) return false;
  var r = e.getBoundingClientRect();
  return r.width > 0 && r.height > 0;
}`;

// First on-screen match of a selector, or null.
const ON_SCREEN_QUERY_JS = `function(selector) {
  return Array.prototype.slice.call(document.querySelectorAll(selector)).find(${ON_SCREEN_JS}) || null;
}`;

// ── Monaco finder (injected into TV page) ──
export const FIND_MONACO = `
  (function findMonacoEditor() {
    // TradingView keeps several Pine Monaco containers in the page: hidden ones
    // from previously opened scripts and, after the panel is closed and
    // reopened, a detached copy with no React fiber. Search all of them
    // (visible first) for the monacoEnv context, then pick the editor that is
    // actually on screen: reads and writes on a hidden editor silently miss the
    // one the user sees (#433). Seen on TradingView Desktop 3.4.1.
    var onScreen = ${ON_SCREEN_JS};
    var cs = Array.prototype.slice.call(document.querySelectorAll('.monaco-editor.pine-editor-monaco'));
    cs.sort(function(a, b) { return onScreen(b) - onScreen(a); });
    for (var c = 0; c < cs.length; c++) {
      var el = cs[c], fiberKey = null;
      for (var i = 0; i < 20 && el; i++) {
        fiberKey = Object.keys(el).find(function(k) { return k.indexOf('__reactFiber$') === 0; });
        if (fiberKey) break;
        el = el.parentElement;
      }
      if (!fiberKey) continue;
      var current = el[fiberKey];
      for (var d = 0; d < 30 && current; d++) {
        var v = current.memoizedProps && current.memoizedProps.value;
        if (v && v.monacoEnv && v.monacoEnv.editor && typeof v.monacoEnv.editor.getEditors === 'function') {
          var env = v.monacoEnv, editors = env.editor.getEditors();
          if (!editors.length) break;
          var chosen = null;
          for (var e = 0; e < editors.length; e++) {
            var dom = editors[e].getDomNode && editors[e].getDomNode();
            if (onScreen(dom)) { chosen = editors[e]; break; }
          }
          return { editor: chosen || editors[editors.length - 1], env: env, onScreen: !!chosen };
        }
        current = current.return;
      }
    }
    return null;
  })()
`;

// The add-to-chart / update-on-chart button. It has one data-qa-id for both states and is searched
// for inside the Pine editor only. Older builds without it: the icon (SVG path) or the exact title
// or text, still inside the editor. Never the Save button: that saved whatever script was open (#518).
const RUN_BUTTON_SVG_PREFIX = 'm10.82 6.82';

const runButtonJS = (enabledOnly) => `
  (function findRunButton() {
    var onScreen = ${ON_SCREEN_JS};
    var find = ${ON_SCREEN_QUERY_JS};
    var box = find('[data-name="pine-dialog"]') || find('[class*="layout__area--bottom"]');
    if (!box) return null;
    var usable = function(b) { return onScreen(b) && !(${enabledOnly} && b.disabled); };
    var how = function(b) { return (b.getAttribute('title') || ${JSON.stringify(LABELS.addToChart.en[0])}).trim(); };
    var hit = Array.prototype.slice.call(box.querySelectorAll('[data-qa-id="add-script-to-chart"]')).find(usable);
    if (hit) return { el: hit, how: how(hit) };
    var exact = new RegExp(${JSON.stringify(exactSource('addToChart', 'updateOnChart'))}, 'i');
    hit = Array.prototype.slice.call(box.querySelectorAll('button')).find(function(b) {
      if (!usable(b)) return false;
      var path = b.querySelector('svg path');
      return exact.test(b.getAttribute('title') || '') || exact.test(b.getAttribute('aria-label') || '') ||
        exact.test((b.textContent || '').trim()) ||
        !!(path && (path.getAttribute('d') || '').indexOf('${RUN_BUTTON_SVG_PREFIX}') === 0);
    });
    return hit ? { el: hit, how: how(hit) } : null;
  })()
`;
// To click it must be enabled; selfcheck only asks whether it is there (a syntax error disables it).
export const FIND_RUN_BUTTON = runButtonJS(true);
export const FIND_RUN_BUTTON_PRESENT = runButtonJS(false);


// Ready means a visible Monaco and a visible script title: the empty shell the old bottom bar
// opens on current builds has Monaco but no title.
export const EDITOR_READY_JS = `(function() {
  var m = ${FIND_MONACO};
  return !!(m && m.onScreen) && !!(${ON_SCREEN_QUERY_JS})('[data-qa-id="pine-script-title-button"]');
})()`;

// 'scripteditor' is the widget's registered name; activateScriptEditorTab()
// silently no-ops while the widget is missing from the bar's enabled list
// (the state after the user closes the panel), so enable + show come first.
// FIND_MONACO, OPEN_EDITOR and CLICK_PINE_BUTTON are also used by the guarded
// Pine development tools (src/pine-development.js).
export const OPEN_EDITOR = `
  (function() {
    var bwb = window.TradingView && window.TradingView.bottomWidgetBar;
    if (!bwb) return false;
    if (typeof bwb.setWidgetAvailability === 'function') bwb.setWidgetAvailability('scripteditor', true);
    if (typeof bwb.showWidget === 'function') bwb.showWidget('scripteditor');
    if (typeof bwb.activateScriptEditorTab === 'function') bwb.activateScriptEditorTab();
    return true;
  })()
`;
// Opens the editor from the side toolbar. Some layouts have no Pine button there; it then sits in
// the "Products" menu. Never clicks while the editor is on screen or loading (that would close it).
// Returns 'open' | 'loading' | 'clicked' | 'no-button' | 'no-menu-entry'; a promise on the
// Products path, so evaluate it with awaitPromise.
export const CLICK_PINE_BUTTON = `
  (function() {
    var onScreen = ${ON_SCREEN_JS};
    var find = ${ON_SCREEN_QUERY_JS};
    if (${EDITOR_READY_JS}) return 'open';
    if (find('[data-name="pine-dialog"]')) return 'loading';
    var btn = find(${JSON.stringify(`[aria-label="${LABELS.pine.en[0]}"]`)}) || find('[data-name="pine-dialog-button"]');
    if (btn) { btn.click(); return 'clicked'; }
    var products = find(${JSON.stringify(words('products').map(w => `button[aria-label="${w}"]`).join(', '))});
    if (!products) return 'no-button';
    return (async function() {
      var wasOpen = String(products.className).indexOf('isOpened') !== -1;
      if (!wasOpen) products.click();
      var want = new RegExp(${JSON.stringify(menuSource('pineEditor'))}, 'i');
      for (var i = 0; i < 10; i++) {
        var row = Array.prototype.slice.call(document.querySelectorAll('[data-qa-id="menu-inner"] [role="row"]'))
          .find(function(e) { return onScreen(e) && want.test((e.textContent || '').trim()); });
        if (row) { row.click(); return 'clicked'; }
        await new Promise(function(r) { setTimeout(r, 100); });
      }
      if (!wasOpen) products.click(); // entry not found: close the menu we opened
      return 'no-menu-entry';
    })();
  })()
`;

const NO_ENTRY = {
  'no-button': 'neither the Pine button nor the Products button was found in the side toolbar',
  'no-menu-entry': 'there is no Pine button and the Products menu has no Pine Editor entry',
};

/**
 * Opens the Pine Editor and waits until it is usable. Returns true, or throws saying what was
 * missing. TradingView's bottom-bar API is used only when the toolbar offers no way in.
 */
export async function ensurePineEditorOpen() {
  if (await evaluate(EDITOR_READY_JS)) return true;

  const way = await evaluateAsync(CLICK_PINE_BUTTON);
  if (NO_ENTRY[way] && !await evaluate(OPEN_EDITOR)) {
    throw new Error(`Could not open Pine Editor: ${NO_ENTRY[way]}, and TradingView's bottom bar is not available.`);
  }

  for (let i = 0; i < 50; i++) {
    await new Promise(r => setTimeout(r, 200));
    if (await evaluate(EDITOR_READY_JS)) return true;
  }
  throw new Error(`Could not open Pine Editor: ${NO_ENTRY[way] ? `${NO_ENTRY[way]}; the bottom bar gave no usable editor` : 'no visible editor with a script title'} within 10 s.`);
}

// ── Editor state + safe UI helpers ──
//
// TradingView's Pine Editor holds ONE buffer bound to ONE script (saved or "Untitled script").
// Monaco setValue() on that buffer does not change the binding, so a naive "set source" or
// "open" silently replaces whatever script is bound — and a later Save writes it to the cloud
// under that script's name. Everything below exists to make that impossible by accident:
// read the binding first, refuse to clobber, and drive TradingView's own menu for new/open/save.

const delay = (ms) => new Promise(r => setTimeout(r, ms));

// TradingView's three blank templates, without the licence and © lines, with TITLE for the default
// titles. Only a script that is exactly one of these is not user work.
const BLANK_TEMPLATES = [
  '//@version=6\nindicator("TITLE")\nplot(close)',
  '//@version=6\nstrategy("TITLE", overlay=true, fill_orders_on_standard_ohlc = true)\n\n' +
    'longCondition = ta.crossover(ta.sma(close, 14), ta.sma(close, 28))\nif (longCondition)\n' +
    '    strategy.entry("My Long Entry Id", strategy.long)\n\n' +
    'shortCondition = ta.crossunder(ta.sma(close, 14), ta.sma(close, 28))\nif (shortCondition)\n' +
    '    strategy.entry("My Short Entry Id", strategy.short)',
  '//@version=6\n\n// @description TODO: add library description here\nlibrary("MyLibrary")\n\n' +
    '// @function TODO: add function description here\n// @param x TODO: add parameter x description here\n' +
    '// @returns TODO: add what function returns\nexport fun(float x) =>\n\t//TODO : add function body and return value here\n\tx',
];

/** Self-contained (also injected into the page): whole-source comparison with the blank templates. */
export function isBlankTemplate(source, templates, titles) {
  const tidy = String(source).replace(/\r\n?/g, '\n').split('\n')
    .filter(l => !/^\/\/ This Pine Script.* Mozilla Public License/.test(l) && !/^\/\/ © \S+\s*$/.test(l))
    .map(l => l.replace(/\s+$/, '')).join('\n')
    .replace(/[']/g, '"').replace(/^\n+|\n+$/g, '')
    .replace(/^(indicator|strategy)\("([^"\n]*)"/m, (all, kind, title) => (titles[kind].includes(title) ? kind + '("TITLE"' : all));
  return templates.includes(tidy);
}

const IS_BLANK_JS = (sourceExpression) =>
  `(${isBlankTemplate.toString()})(${sourceExpression}, ${JSON.stringify(BLANK_TEMPLATES)}, ${JSON.stringify({ indicator: words('myScript'), strategy: words('myStrategy') })})`;

export const EDITOR_STATE_JS = `
  (function() {
    var m = ${FIND_MONACO};
    var title = document.querySelector('[data-qa-id="pine-script-title-button"]')?.textContent?.trim() || null;
    var nameBtns = document.querySelectorAll('[class*="nameButton"]');
    for (var i = 0; !title && i < nameBtns.length; i++) {
      if (nameBtns[i].offsetParent !== null) { title = (nameBtns[i].textContent || '').trim(); break; }
    }
    var versionLabel = null;
    var all = document.querySelectorAll('button, [class*="button"]');
    for (var j = 0; j < all.length; j++) {
      var tip = all[j].getAttribute('data-tooltip') || all[j].getAttribute('title') || '';
      if (new RegExp(${JSON.stringify(containsSource('selectVersion'))}, 'i').test(tip) && all[j].offsetParent !== null) { versionLabel = (all[j].textContent || '').trim(); break; }
    }
    var saveUnsaved = false;
    var btns = document.querySelectorAll('button');
    for (var k = 0; k < btns.length; k++) {
      var c = String(btns[k].className || '');
      if (c.indexOf('saveButton') !== -1 && /unsaved/.test(c)) { saveUnsaved = true; break; }
    }
    // While a save is in flight the button swaps its data-qa-id: not saved yet.
    var savePending = !!document.querySelector('[data-qa-id="pine-script-save-pending-button"]');
    var value = m ? m.editor.getValue() : null;
    var norm = value === null ? '' : value.replace(/\\r\\n/g, '\\n');
    var lineCount = value === null ? null : norm.split('\\n').length;
    var isUntitled = !title || new RegExp(${JSON.stringify(UNTITLED_SOURCE)}, 'i').test(title);
    // Title declared by the script itself: indicator("...") / strategy("...") / library("...")
    var tm = norm.match(/^[ \\t]*(indicator|strategy|library)\\s*\\(\\s*(["'])([^"'\\n]*)\\2/m);
    var scriptTitle = tm ? tm[3] : null;
    // TradingView's blank templates are not user work.
    var pristine = isUntitled && value !== null && ${IS_BLANK_JS('value')};
    // A saved script reports "Unsaved version" once modified. An untitled script has no version
    // selector, so for it "unsaved" means: holds something other than the blank template.
    var isUnsavedVersion = new RegExp(${JSON.stringify(exactSource('unsavedVersion'))}, 'i').test(versionLabel || '');
    var unsaved = savePending || (isUntitled ? !pristine : (isUnsavedVersion || saveUnsaved));
    return {
      editor_found: !!m,
      title: title,
      version_label: versionLabel,
      unsaved: unsaved,
      is_untitled: isUntitled,
      pristine_template: pristine,
      script_title: scriptTitle,
      line_count: lineCount,
      char_count: value === null ? null : value.length
    };
  })()
`;

const CLICK_TITLE_MENU_JS = `
  (function() {
    var title = (${ON_SCREEN_QUERY_JS})('[data-qa-id="pine-script-title-button"]');
    if (title) { title.click(); return true; }
    var els = document.querySelectorAll('[class*="nameButton"]');
    for (var i = 0; i < els.length; i++) { if (els[i].offsetParent !== null) { els[i].click(); return true; } }
    return false;
  })()
`;

const MENU_ITEM_SELECTOR = '[data-qa-id="menu-inner"] [role="row"], [role="menuitem"], [class*="menu"] [class*="item"], [class*="popup"] [class*="item"], [class*="dropdown"] [class*="item"]';

// Finds the first visible menu row that is exactly the label (any language), optionally followed
// by an ellipsis or shortcut. mode: 'click' → clicks it, returns its text
//                           mode: 'rect'  → returns its centre {x,y} (for hover flyouts)
export const menuItemJS = (key, mode) => `
  (function() {
    var exact = new RegExp(${JSON.stringify(menuSource(key))}, 'i');
    var e = Array.prototype.slice.call(document.querySelectorAll(${JSON.stringify(MENU_ITEM_SELECTOR)}))
      .find(function(x) { return x.offsetParent !== null && exact.test((x.textContent || '').trim()); });
    if (!e) return null;
    ${mode === 'click'
      ? "var s = (e.textContent || '').trim(); e.click(); return s;"
      : 'var r = e.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 };'}
  })()
`;

// Centre of the first visible leaf-ish element inside an open menu whose text is the label. Only
// menus are searched: Chinese labels repeat elsewhere (the toolbar's Indicators is also "指標").
export const flyoutItemRectJS = (key) => `
  (function() {
    var want = ${JSON.stringify(words(key))};
    var roots = document.querySelectorAll('[data-qa-id="menu-inner"], [data-name="menu-inner"], [role="menu"], [class*="menuBox"]');
    for (var r = 0; r < roots.length; r++) {
      var els = roots[r].querySelectorAll('*');
      for (var i = 0; i < els.length; i++) {
        var e = els[i];
        if (e.children.length > 4 || e.offsetParent === null || want.indexOf((e.textContent || '').trim()) === -1) continue;
        var box = e.getBoundingClientRect();
        if (box.width > 0 && box.height > 0) return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
      }
    }
    return null;
  })()
`;

// ── Dialogs ──
// Neither has role="dialog"; both are found by data-name and their buttons by data-qa-id.
const RENAME_DIALOG = `(${ON_SCREEN_QUERY_JS})('[data-name="rename-dialog"]')`;
const WARNING_DIALOG = `(${ON_SCREEN_QUERY_JS})('[data-name="warning-dialog"]')`;
const RENAME_OPEN_JS = `!!${RENAME_DIALOG}`;
const WARNING_OPEN_JS = `!!${WARNING_DIALOG}`;

// The name dialog of an untitled script. Returns 'none', 'unidentified', or 'ready' after filling
// in the name.
export const SAVE_DIALOG_JS = (name) => `
  (function() {
    var d = ${RENAME_DIALOG};
    if (!d) return 'none';
    var name = ${JSON.stringify(name || null)};
    if (name) {
      var input = d.querySelector('input');
      if (!input) return 'unidentified';
      input.focus();
      Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set.call(input, name);
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new Event('change', { bubbles: true }));
    }
    return 'ready';
  })()
`;

const clickRenameJS = (id) => `
  (function() {
    var d = ${RENAME_DIALOG};
    var b = d && d.querySelector('[data-qa-id="${id}"]');
    if (!b || b.disabled) return false;
    b.click();
    return true;
  })()
`;
export const CONFIRM_SAVE_JS = clickRenameJS('save-btn');
export const CANCEL_SAVE_JS = clickRenameJS('cancel-btn');

// "Save the script before switching?" Its ok-btn SAVES and is never clicked. Returns null (no
// dialog), 'discarded' (only with `discard`), 'cancelled', or 'unidentified' (cancelled if possible).
export const UNSAVED_PROMPT_JS = (discard) => `
  (function() {
    var d = ${WARNING_DIALOG};
    if (!d) return null;
    var cancel = d.querySelector('[data-qa-id="cancel-btn"]');
    var b = ${!!discard} ? d.querySelector('[data-qa-id="dontSave-btn"]') : cancel;
    if (!b) { if (cancel) cancel.click(); return 'unidentified'; }
    b.click();
    return ${!!discard} ? 'discarded' : 'cancelled';
  })()
`;

async function assertNoUnsavedPrompt() {
  if (await evaluate(WARNING_OPEN_JS)) throw new Error('A TradingView warning dialog is already open. Answer it first; nothing was changed.');
}

/** Answers the dialog a switch of scripts raised: "don't save" with force, otherwise cancel. */
async function answerUnsavedPrompt(force) {
  const answer = await evaluate(UNSAVED_PROMPT_JS(force));
  if (answer === 'cancelled') throw new Error('TradingView asked whether to save before switching. Cancelled; nothing was changed. Save first (pine_save) or pass force:true to discard.');
  if (answer === 'unidentified') throw new Error('TradingView showed a warning without a "don\'t save" button. Nothing was discarded; check the editor.');
  return answer;
}

const PICKER_OPEN_JS = `!!(${ON_SCREEN_QUERY_JS})('[data-name="open-user-script-dialog"]')`;

async function realMouse(x, y, { click = true } = {}) {
  const c = await getClient();
  await c.Input.dispatchMouseEvent({ type: 'mouseMoved', x, y });
  if (click) {
    await c.Input.dispatchMouseEvent({ type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
    await c.Input.dispatchMouseEvent({ type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
  }
}

async function pressEscape() {
  const c = await getClient();
  await c.Input.dispatchKeyEvent({ type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  await c.Input.dispatchKeyEvent({ type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
}

async function openTitleMenu() {
  const ok = await evaluate(CLICK_TITLE_MENU_JS);
  if (!ok) throw new Error('Pine Editor title control not found (TradingView UI may have changed). Nothing was changed.');
  await delay(500);
}

/**
 * Which script is the editor bound to, and does it have unsaved changes?
 * Read this before any operation that replaces the buffer.
 */
export async function getEditorState() {
  await ensurePineEditorOpen();
  const s = await evaluate(EDITOR_STATE_JS);
  if (!s || !s.editor_found) throw new Error('Monaco editor not found.');
  return { success: true, ...s };
}

/** Title declared by a Pine source: indicator("...") / strategy("...") / library("..."). */
export function scriptTitleOf(source) {
  const m = String(source || '').match(/^[ \t]*(indicator|strategy|library)\s*\(\s*(["'])([^"'\n]*)\2/m);
  return m ? m[3] : null;
}

/**
 * Pure guard (unit-tested): decides whether the editor buffer may be replaced.
 *  - saved script with unsaved changes → refuse
 *  - saved script, clean → refuse unless `target` names exactly that script
 *  - untitled script holding real work (not the blank template) → refuse, EXCEPT when the caller
 *    is iterating on that same script (incomingTitle equals the buffer's own indicator() title)
 *  - `force` bypasses everything
 * Throws a descriptive Error; returns nothing on success.
 */
export function assertBufferReplaceable(state, { force = false, target, incomingTitle, action = 'replace the editor buffer' } = {}) {
  if (force) return;
  const lines = state.line_count != null ? ` (${state.line_count} lines)` : '';

  if (state.is_untitled) {
    if (!state.unsaved) return; // blank template — nothing to lose
    const own = state.script_title || 'untitled';
    const sameScript = incomingTitle != null && state.script_title != null
      && incomingTitle === state.script_title && !DEFAULT_SCRIPT_TITLES.includes(state.script_title);
    if (sameScript) return; // iterating on the same untitled script
    throw new Error(`Refusing to ${action}: the Pine Editor holds unsaved work titled "${own}"${lines} in an untitled script` +
      (incomingTitle != null ? ` and the new source is titled "${incomingTitle}"` : '') +
      `. Save it first (pine_save), or pass force:true to discard it.`);
  }

  if (state.unsaved) {
    throw new Error(`Refusing to ${action}: the Pine Editor has unsaved changes in "${state.title}"${lines}. ` +
      `Save them first (pine_save), or pass force:true to discard them.`);
  }
  if (target !== state.title) {
    throw new Error(`Refusing to ${action}: the editor is bound to the saved script "${state.title}" — this would overwrite it. ` +
      `Pass target:${JSON.stringify(state.title)} to confirm you mean to replace that script's source, or create a fresh script first with pine_new.`);
  }
}

// ── Pure / offline functions ──

export function analyze({ source }) {
  const lines = source.split('\n');
  const diagnostics = [];

  let isV6 = false;
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith('//@version=6')) { isV6 = true; break; }
    if (trimmed.startsWith('//@version=')) break;
    if (trimmed === '' || trimmed.startsWith('//')) continue;
    break;
  }

  const arrays = new Map();
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const fromMatch = line.match(/(\w+)\s*=\s*array\.from\(([^)]*)\)/);
    if (fromMatch) {
      const name = fromMatch[1].trim();
      const args = fromMatch[2].trim();
      const size = args === '' ? 0 : args.split(',').length;
      arrays.set(name, { name, size, line: i + 1 });
      continue;
    }
    const newMatch = line.match(/(\w+)\s*=\s*array\.new(?:<\w+>|_\w+)\((\d+)?/);
    if (newMatch) {
      const name = newMatch[1].trim();
      const size = newMatch[2] !== undefined ? parseInt(newMatch[2], 10) : null;
      arrays.set(name, { name, size, line: i + 1 });
    }
  }

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const pattern = /array\.(get|set)\(\s*(\w+)\s*,\s*(-?\d+)/g;
    let match;
    while ((match = pattern.exec(line)) !== null) {
      const method = match[1];
      const arrName = match[2];
      const idx = parseInt(match[3], 10);
      const info = arrays.get(arrName);
      if (!info || info.size === null) continue;
      if (idx < 0 || idx >= info.size) {
        diagnostics.push({
          line: i + 1, column: match.index + 1,
          message: `array.${method}(${arrName}, ${idx}) — index ${idx} out of bounds (array size is ${info.size})`,
          severity: 'error',
        });
      }
    }
  }

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const firstLastPattern = /(\w+)\.(first|last)\(\)/g;
    let match;
    while ((match = firstLastPattern.exec(line)) !== null) {
      const arrName = match[1];
      if (arrName === 'array') continue;
      const info = arrays.get(arrName);
      if (info && info.size === 0) {
        diagnostics.push({
          line: i + 1, column: match.index + 1,
          message: `${arrName}.${match[2]}() called on possibly empty array (declared with size 0)`,
          severity: 'warning',
        });
      }
    }
  }

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();
    if (trimmed.includes('strategy.entry') || trimmed.includes('strategy.close')) {
      let hasStrategyDecl = false;
      for (const l of lines) {
        if (l.trim().startsWith('strategy(')) { hasStrategyDecl = true; break; }
      }
      if (!hasStrategyDecl) {
        diagnostics.push({
          line: i + 1, column: 1,
          message: 'strategy.entry/close used but no strategy() declaration found — did you mean to use indicator()?',
          severity: 'error',
        });
        break;
      }
    }
  }

  if (!isV6 && source.includes('//@version=')) {
    const vMatch = source.match(/\/\/@version=(\d+)/);
    if (vMatch && parseInt(vMatch[1]) < 5) {
      diagnostics.push({
        line: 1, column: 1,
        message: `Script uses Pine v${vMatch[1]} — consider upgrading to v6 for latest features`,
        severity: 'info',
      });
    }
  }

  return {
    success: true,
    issue_count: diagnostics.length,
    diagnostics,
    note: diagnostics.length === 0 ? 'No static analysis issues found. Use pine_compile or pine_smart_compile for full server-side compilation check.' : undefined,
  };
}

export async function check({ source }) {
  const formData = new URLSearchParams();
  formData.append('source', source);

  const response = await fetch(
    'https://pine-facade.tradingview.com/pine-facade/translate_light?user_name=Guest&pine_id=00000000-0000-0000-0000-000000000000',
    {
      method: 'POST',
      headers: {
        'Accept': 'application/json',
        'Content-Type': 'application/x-www-form-urlencoded',
        'Referer': 'https://www.tradingview.com/',
      },
      body: formData,
    }
  );

  if (!response.ok) {
    throw new Error(`TradingView API returned ${response.status}: ${response.statusText}`);
  }

  const result = await response.json();
  const errors = [];
  const warnings = [];
  const inner = result?.result;

  if (inner) {
    if (inner.errors2 && inner.errors2.length > 0) {
      for (const e of inner.errors2) {
        errors.push({
          line: e.start?.line, column: e.start?.column,
          end_line: e.end?.line, end_column: e.end?.column,
          message: e.message,
        });
      }
    }
    if (inner.warnings2 && inner.warnings2.length > 0) {
      for (const w of inner.warnings2) {
        warnings.push({ line: w.start?.line, column: w.start?.column, message: w.message });
      }
    }
  }

  if (result.error && typeof result.error === 'string') {
    errors.push({ message: result.error });
  }

  const compiled = errors.length === 0;
  return {
    success: true,
    compiled,
    error_count: errors.length,
    warning_count: warnings.length,
    errors: errors.length > 0 ? errors : undefined,
    warnings: warnings.length > 0 ? warnings : undefined,
    note: compiled ? 'Pine Script compiled successfully.' : undefined,
  };
}

// ── Functions requiring TradingView connection ──

export async function getSource() {
  await ensurePineEditorOpen();

  const source = await evaluate(`
    (function() {
      var m = ${FIND_MONACO};
      if (!m) return null;
      return m.editor.getValue();
    })()
  `);

  if (source === null || source === undefined) {
    throw new Error('Monaco editor found but getValue() returned null.');
  }

  return { success: true, source, line_count: source.split('\n').length, char_count: source.length };
}

/**
 * Replace the editor buffer. Guarded: refuses if the buffer has unsaved changes, or if it is
 * bound to a saved script and `target` does not name that script (see assertBufferReplaceable).
 */
export async function setSource({ source, target, force = false } = {}) {
  if (typeof source !== 'string') throw new Error('source (string) is required.');
  const state = await getEditorState();
  assertBufferReplaceable(state, { force: !!force, target, incomingTitle: scriptTitleOf(source), action: 'replace the editor buffer' });

  const escaped = JSON.stringify(source);
  const set = await evaluate(`
    (function() {
      var m = ${FIND_MONACO};
      if (!m) return false;
      m.editor.setValue(${escaped});
      return true;
    })()
  `);

  if (!set) throw new Error('Monaco found but setValue() failed.');
  const after = await evaluate(EDITOR_STATE_JS);
  return {
    success: true,
    lines_set: source.split('\n').length,
    title: after?.title ?? state.title,
    replaced_saved_script: !state.is_untitled,
    note: state.is_untitled
      ? 'Buffer was an untitled script; use pine_save to persist it.'
      : `Buffer of saved script "${state.title}" replaced in the editor only — unsaved until pine_save.`,
  };
}


// Studies on the chart, with what changes when a Pine script behind one is updated.
const STUDIES_JS = `
  (function() {
    try {
      var chart = window.TradingViewApi._activeChartWidgetWV.value();
      return chart.getAllStudies().map(function(s) {
        var sig = [];
        try {
          sig = chart.getStudyById(s.id).getInputValues()
            .filter(function(i) { return i.id === 'text' || i.id === 'pineId' || i.id === 'pineVersion'; })
            .map(function(i) { return i.value; });
        } catch (e) { /* not a Pine study */ }
        return { id: s.id, name: s.name, sig: JSON.stringify(sig) };
      });
    } catch (e) { return null; }
  })()
`;

const MARKERS_JS = `
  (function() {
    var m = ${FIND_MONACO};
    if (!m) return [];
    var model = m.editor.getModel();
    if (!model) return [];
    return m.env.editor.getModelMarkers({ resource: model.uri }).map(function(mk) {
      return { line: mk.startLineNumber, column: mk.startColumn, message: mk.message, severity: mk.severity };
    });
  })()
`;

const SOURCE_JS = `
  (function() {
    var m = ${FIND_MONACO};
    return m ? m.editor.getValue() : null;
  })()
`;

const hasErrors = (markers) => markers.some(e => e.severity >= 8);

/** The names a study of this source can have on the chart: its title and short title. */
export function studyNamesOf(source) {
  const args = String(source || '').match(/^[ \t]*(?:indicator|strategy)\s*\(([\s\S]{0,400})/m)?.[1];
  if (!args) return [];
  const first = args.match(/^\s*(?:title\s*=\s*)?(["'])(.*?)\1(?:\s*,\s*(["'])(.*?)\3)?/);
  const short = args.split(')')[0].match(/shorttitle\s*=\s*(["'])(.*?)\1/)?.[2];
  return [first?.[2], first?.[4], short].filter(Boolean);
}

const CLICK_RUN_BUTTON_JS = `
  (function() {
    var found = ${FIND_RUN_BUTTON};
    if (!found) return null;
    found.el.click();
    return found.how;
  })()
`;

/**
 * Clicks add-to-chart / update-on-chart (waiting up to 5 s for the button, which is briefly gone
 * after the source changes), then waits up to 10 s for the study to be added or updated, or for a
 * compile error. No keyboard shortcut fallback: it could report success without doing anything.
 */
export async function compile() {
  await ensurePineEditorOpen();
  const before = await evaluate(STUDIES_JS);
  const names = studyNamesOf(await evaluate(SOURCE_JS));

  let clicked = null;
  for (let i = 0; i < 20 && !clicked; i++) {
    clicked = await evaluate(CLICK_RUN_BUTTON_JS);
    if (!clicked) await delay(250);
  }
  if (!clicked) {
    const errors = (await evaluate(MARKERS_JS)) || [];
    return { success: false, button_clicked: null, has_errors: hasErrors(errors), errors, study_added: null, study_updated: null,
      error: 'The add-to-chart / update-on-chart button did not appear within 5 s. Nothing was clicked.' };
  }

  let errors = [], after = null, added = false, updated = false;
  for (let i = 0; i < 40; i++) {
    await delay(250);
    errors = (await evaluate(MARKERS_JS)) || [];
    after = await evaluate(STUDIES_JS);
    if (before && after) {
      // Only a study named like this script counts; anything else on the chart may change on its own.
      const old = new Map(before.map(s => [s.id, s.sig]));
      const mine = after.filter(s => names.includes(s.name));
      added = mine.some(s => !old.has(s.id));
      updated = mine.some(s => old.has(s.id) && old.get(s.id) !== s.sig);
    }
    // Markers can be stale right after the click, so give a compile error a second to settle.
    if (added || updated || (i >= 3 && hasErrors(errors))) break;
  }

  const known = !!(before && after);
  const failed = hasErrors(errors);
  const success = !failed && (added || updated);
  return {
    success, button_clicked: clicked, has_errors: failed, errors,
    study_added: known ? added : null, study_updated: known ? updated : null,
    ...(success ? {} : { error: failed ? 'Compile errors; see errors.'
      : '無法確認 (cannot confirm): the button was clicked, but no study named like this script was added or updated within 10 s. Check the chart.' }),
  };
}

export async function getErrors() {
  await ensurePineEditorOpen();

  const errors = await evaluate(`
    (function() {
      var m = ${FIND_MONACO};
      if (!m) return [];
      var model = m.editor.getModel();
      if (!model) return [];
      var markers = m.env.editor.getModelMarkers({ resource: model.uri });
      return markers.map(function(mk) {
        return { line: mk.startLineNumber, column: mk.startColumn, message: mk.message, severity: mk.severity };
      });
    })()
  `);

  return {
    success: true,
    has_errors: errors?.length > 0,
    error_count: errors?.length || 0,
    errors: errors || [],
  };
}

// The editor's Save button; its menu item is the fallback when the button is not there.
const CLICK_SAVE_BUTTON_JS = `
  (function() {
    var b = (${ON_SCREEN_QUERY_JS})('[data-qa-id="pine-script-save-button"]');
    if (!b || b.disabled) return null;
    b.click();
    return true;
  })()
`;

/**
 * Save the bound script with the editor's Save button, or "Save script" in the title menu.
 * Ctrl+S via CDP is not honoured on macOS. For an untitled script TradingView opens a name dialog;
 * `name` overrides its pre-filled value. Reports success only when the version selector no longer
 * shows "Unsaved version".
 */
export async function save({ name } = {}) {
  const before = await getEditorState();
  if (await evaluate(RENAME_OPEN_JS)) throw new Error('A name dialog is already open. Close it first; nothing was saved.');

  const byButton = await evaluate(CLICK_SAVE_BUTTON_JS);
  if (!byButton) {
    await openTitleMenu();
    if (!await evaluate(menuItemJS('saveScript', 'click'))) {
      await pressEscape();
      throw new Error('Neither the Save button nor "Save script" in the Pine Editor menu was usable. Nothing was saved.');
    }
  }

  // Untitled scripts get a name dialog
  let dialog = 'none';
  for (let i = 0; i < (before.is_untitled ? 15 : 4) && dialog === 'none'; i++) {
    await delay(200);
    dialog = await evaluate(SAVE_DIALOG_JS(name));
  }
  let confirmed = false;
  if (dialog === 'ready') {
    await delay(200);
    confirmed = await evaluate(CONFIRM_SAVE_JS);
  }

  let after = null, saved = false;
  for (let i = 0; i < 30 && (dialog === 'none' || confirmed); i++) {
    await delay(200);
    after = await evaluate(EDITOR_STATE_JS);
    // An untitled script is saved once it has a version or a name of its own.
    saved = !!(after && !after.unsaved && (!before.is_untitled || after.version_label || !after.is_untitled))
      && !(dialog === 'ready' && await evaluate(RENAME_OPEN_JS));
    if (saved) break;
  }
  // Never leave the name dialog on screen after a failure.
  const cancelled = !saved && await evaluate(CANCEL_SAVE_JS);

  return {
    success: saved,
    action: dialog === 'ready' ? 'saved_with_dialog' : byButton ? 'save_button' : 'menu_save_script',
    title: after?.title ?? before.title,
    version_label: after?.version_label ?? null,
    was_unsaved: before.unsaved,
    ...(saved ? {} : { error: `Save did not register.${cancelled ? ' The name dialog was cancelled.' : ''} Check the editor for an error message.` }),
  };
}

export async function getConsole() {
  await ensurePineEditorOpen();

  const entries = await evaluate(`
    (function() {
      var results = [];
      var rows = document.querySelectorAll('[class*="consoleRow"], [class*="log-"], [class*="consoleLine"]');
      if (rows.length === 0) {
        var bottomArea = document.querySelector('[class*="layout__area--bottom"]')
          || document.querySelector('[class*="bottom-widgetbar-content"]');
        if (bottomArea) {
          rows = bottomArea.querySelectorAll('[class*="message"], [class*="log"], [class*="console"]');
        }
      }
      if (rows.length === 0) {
        var pinePanel = document.querySelector('.pine-editor-container')
          || document.querySelector('[class*="pine-editor"]')
          || document.querySelector('[class*="layout__area--bottom"]');
        if (pinePanel) {
          var allSpans = pinePanel.querySelectorAll('span, div');
          for (var s = 0; s < allSpans.length; s++) {
            var txt = allSpans[s].textContent.trim();
            if (/^\\d{2}:\\d{2}:\\d{2}/.test(txt) || /error|warning|info/i.test(allSpans[s].className)) {
              rows = Array.from(rows || []);
              rows.push(allSpans[s]);
            }
          }
        }
      }
      for (var i = 0; i < rows.length; i++) {
        var text = rows[i].textContent.trim();
        if (!text) continue;
        var ts = null;
        var tsMatch = text.match(/^(\\d{4}-\\d{2}-\\d{2}\\s+)?\\d{2}:\\d{2}:\\d{2}/);
        if (tsMatch) ts = tsMatch[0];
        var type = 'info';
        var cls = rows[i].className || '';
        if (/error/i.test(cls) || new RegExp(${JSON.stringify(containsSource('errorWord'))}, 'i').test(text.substring(0, 30))) type = 'error';
        else if (new RegExp(${JSON.stringify(containsSource('compileWord'))}, 'i').test(text.substring(0, 40))) type = 'compile';
        else if (/warn/i.test(cls)) type = 'warning';
        results.push({ timestamp: ts, type: type, message: text });
      }
      return results;
    })()
  `);

  return { success: true, entries: entries || [], entry_count: entries?.length || 0 };
}

/**
 * Create a genuinely new script through the editor menu: title control → "Create new" (a hover
 * flyout) → Indicator / Strategy / Library. This rebinds the editor to a fresh "Untitled script".
 * The old implementation merely setValue()'d a template over the current buffer — which left the
 * editor bound to whatever script was open, so the next Save overwrote that script.
 * Guarded: refuses if the current buffer has unsaved changes (unless force).
 */
export async function newScript({ type = 'indicator', force = false } = {}) {
  const kindKey = ['indicator', 'strategy', 'library'].find(k => k === String(type).toLowerCase());
  const kind = kindKey && LABELS[kindKey].en[0];
  if (!kind) throw new Error(`Unknown script type "${type}". Use indicator, strategy, or library.`);

  const state = await getEditorState();
  if (state.unsaved && !force) {
    throw new Error(`Refusing to create a new script: the editor has unsaved changes in "${state.title || LABELS.untitledScript.en[0]}" ` +
      `(${state.line_count} lines). Save them first (pine_save) or pass force:true to discard them.`);
  }
  await assertNoUnsavedPrompt();

  await openTitleMenu();
  const createNew = await evaluate(menuItemJS('createNew', 'rect'));
  if (!createNew) {
    await pressEscape();
    throw new Error('"Create new" not found in the Pine Editor menu (TradingView UI may have changed). Nothing was changed.');
  }

  // "Create new" is a flyout that opens on hover; a plain click does nothing.
  await realMouse(createNew.x, createNew.y, { click: false });
  await delay(700);
  let item = await evaluate(flyoutItemRectJS(kindKey));
  if (!item) {
    await realMouse(createNew.x, createNew.y);
    await delay(700);
    item = await evaluate(flyoutItemRectJS(kindKey));
  }
  if (!item) {
    await pressEscape();
    throw new Error(`"${kind}" not found in the "Create new" flyout (TradingView UI may have changed). Nothing was changed.`);
  }
  await realMouse(item.x, item.y);

  let after = null;
  for (let i = 0; i < 25; i++) {
    await delay(200);
    if (await answerUnsavedPrompt(force)) continue;
    after = await evaluate(EDITOR_STATE_JS);
    // Discarding work: only the blank template proves the editor really switched.
    if (after && after.is_untitled && after.line_count !== null && after.line_count < 20 && (!state.unsaved || after.pristine_template)) {
      return {
        success: true,
        type: kind.toLowerCase(),
        action: 'new_script_created',
        title: after.title,
        lines: after.line_count,
        previous_script: state.title,
        note: 'Editor is bound to a fresh untitled script; pine_set_source may now replace its buffer without a target.',
      };
    }
  }
  throw new Error(`Clicked "${kind}" but the editor did not switch to a new untitled script ` +
    `(title is "${after?.title}", ${after?.line_count} lines). Check the editor before writing.`);
}

/**
 * Open a saved script through the editor's own "Open script…" dialog so the editor is genuinely
 * bound to it. The old implementation fetched the source over pine-facade and setValue()'d it into
 * whatever script was open, leaving the binding unchanged — a later Save wrote the opened script's
 * code into the previously bound script.
 * Guarded: refuses if the current buffer has unsaved changes (unless force).
 */
export function resolveSavedScript(scripts, want) {
  want = String(want).trim().toLowerCase();
  const exact = scripts.filter(s => [s.name,s.title].some(t => (t || '').toLowerCase() === want));
  const candidates = exact.length ? exact : scripts.filter(s => [s.name,s.title].some(t => (t || '').toLowerCase().includes(want)));
  if (candidates.length > 1) throw new Error('Ambiguous script name; use the exact unique saved name or pine_development_load with script_id.');
  return candidates[0];
}

export async function openScript({ name, force = false } = {}) {
  if (!name || !String(name).trim()) throw new Error('name is required.');

  const state = await getEditorState();
  if (state.unsaved && !force) {
    throw new Error(`Refusing to open "${name}": the editor has unsaved changes in "${state.title || LABELS.untitledScript.en[0]}" ` +
      `(${state.line_count} lines). Save them first (pine_save) or pass force:true to discard them.`);
  }

  // Resolve the exact saved-script name (exact match first, then substring), case-insensitive.
  const list = await listScripts();
  const want = String(name).trim().toLowerCase();
  const scripts = list.scripts || [];
  const match = resolveSavedScript(scripts, want);
  if (!match) throw new Error(`Script "${name}" not found. Use pine_list_scripts to see available scripts.`);

  const remote = await evaluateAsync(`fetch('https://pine-facade.tradingview.com/pine-facade/get/'+encodeURIComponent(${JSON.stringify(match.id)})+'/'+encodeURIComponent(${JSON.stringify(match.version)}),{credentials:'include'}).then(r=>{if(!r.ok)throw Error('Cannot verify saved Pine source');return r.json()})`);
  if (typeof remote?.source !== 'string') throw new Error('Saved Pine source missing');
  const sourceMatches = async () => (await getSource()).source.replace(/\r\n/g,'\n') === remote.source.replace(/\r\n/g,'\n');

  if (state.title === match.name && !state.unsaved && await sourceMatches()) {
    return { success: true, name: match.name, script_id: match.id, version: match.version, title: state.title, lines: state.line_count, already_open: true, opened: true, source: 'ui' };
  }

  await assertNoUnsavedPrompt();
  await openTitleMenu();
  const clicked = await evaluate(menuItemJS('openScript', 'click'));
  if (!clicked) {
    await pressEscape();
    throw new Error('"Open script…" not found in the Pine Editor menu (TradingView UI may have changed). Nothing was changed.');
  }

  let dialogSeen = false;
  for (let i = 0; i < 20; i++) {
    await delay(200);
    if (await evaluate(PICKER_OPEN_JS)) { dialogSeen = true; break; }
  }
  if (!dialogSeen) throw new Error('The "Open my script" dialog did not appear.');

  // The picker is virtualized. Filter before locating its exact name row,
  // and click the row container, not a nested text span.
  const picked = await evaluateAsync(`(async()=>{
    const dlg=document.querySelector('[data-name="open-user-script-dialog"]');
    if(!dlg)throw Error('Exact saved-script picker unavailable');
    const name=${JSON.stringify(match.name)};
    const find=()=>[...dlg.querySelectorAll('[data-name="open-script-dialog-item-name"]')].filter(e=>e.textContent.trim()===name);
    let rows=find();
    if(!rows.length){const input=dlg.querySelector('input[type="text"]');if(input){
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input,name);
      input.dispatchEvent(new Event('input',{bubbles:true}));
      for(let i=0;i<20&&!rows.length;i++){await new Promise(r=>setTimeout(r,150));rows=find();}
    }}
    if(rows.length!==1)throw Error('Saved-script row missing or ambiguous');
    rows[0].parentElement.click();return true;
  })()`);
  if (!picked) throw new Error('Saved-script row was not selected');

  const closePicker = () => evaluate(`(function() { var b = document.querySelector('[data-name="open-user-script-dialog"] [data-qa-id="close"]'); if (b) b.click(); return !!b; })()`);
  let after = null;
  try {
    for (let i = 0; i < 25; i++) {
      await delay(200);
      if (await answerUnsavedPrompt(force)) continue;
      after = await evaluate(EDITOR_STATE_JS);
      if (after && after.title === match.name && await sourceMatches()) break;
    }
  } finally {
    await closePicker();
  }

  if (!after || after.title !== match.name || !await sourceMatches()) {
    throw new Error(`Clicked "${match.name}" but the editor title is "${after?.title}" — open did not complete.`);
  }

  return { success: true, name: match.name, script_id: match.id, version: match.version, title: after.title, lines: after.line_count, opened: true, source: 'ui' };
}

export async function listScripts() {
  const scripts = await evaluateAsync(`
    fetch('https://pine-facade.tradingview.com/pine-facade/list/?filter=saved', { credentials: 'include' })
      .then(function(r) { return r.json(); })
      .then(function(data) {
        if (!Array.isArray(data)) return {scripts: [], error: 'Unexpected response from pine-facade'};
        return {
          scripts: data.map(function(s) {
            return {
              id: s.scriptIdPart || null,
              name: s.scriptName || s.scriptTitle || 'Untitled',
              title: s.scriptTitle || null,
              version: s.version || null,
              modified: s.modified || null,
            };
          })
        };
      })
      .catch(function(e) { return {scripts: [], error: e.message}; })
  `);

  return {
    success: true,
    scripts: scripts?.scripts || [],
    count: scripts?.scripts?.length || 0,
    source: 'internal_api',
    error: scripts?.error,
  };
}
