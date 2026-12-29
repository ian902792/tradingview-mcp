/**
 * Core Pine Script logic — shared between MCP tools and CLI.
 * All functions accept plain options objects and return plain JS objects.
 * They throw on error (callers catch and format).
 */
import { evaluate, evaluateAsync, getClient } from '../connection.js';
import { LABELS, words, escapeRe, exactSource, containsSource, menuSource, UNTITLED_SOURCE, DEFAULT_SCRIPT_TITLES } from './labels.js';

// Is an element really on screen? A closed Pine editor leaves copies behind: one with no box at
// all, and Monaco's overlay container with a zero-sized box under #overlap-manager-root.
export const ON_SCREEN_JS = `function(e) {
  if (!e || (e.closest && e.closest('#overlap-manager-root'))) return false;
  var r = e.getBoundingClientRect();
  return r.width > 0 && r.height > 0;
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

// The Pine Editor's add/update-to-chart control is an ICON-ONLY button on
// TradingView Desktop 3.4.x: no text, and no title until a script has been
// added once (then it gains title="Update on chart"). Matching on text alone
// silently falls through to the Save button, which reports success while
// never putting the study on the chart. Identify it by title, then by its
// SVG path, before falling back to text. Never falls back to the editor's Save
// button: that saved whatever script happened to be open (#518).
const RUN_BUTTON_SVG_PREFIX = 'm10.82 6.82';

export const FIND_RUN_BUTTON = `
  (function findRunButton() {
    var btns = document.querySelectorAll('button');
    var byTitle = null, byText = null, byPath = null;
    for (var i = 0; i < btns.length; i++) {
      var b = btns[i];
      var r = b.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) continue;
      var text = (b.textContent || '').trim();
      if (new RegExp(${JSON.stringify(containsSource('saveAndAddToChart'))}, 'i').test(text)) return { el: b, how: text };
      var attr = (b.getAttribute('title') || '') + ' ' + (b.getAttribute('aria-label') || '');
      if (!byTitle && new RegExp(${JSON.stringify(containsSource('addToChart', 'updateOnChart'))}, 'i').test(attr)) byTitle = b;
      if (!byText && new RegExp(${JSON.stringify('^' + containsSource('addToChart', 'updateOnChart'))}, 'i').test(text)) byText = b;
      if (!byPath) {
        var pathEl = b.querySelector('svg path');
        var d = pathEl ? (pathEl.getAttribute('d') || '') : '';
        if (d.indexOf('${RUN_BUTTON_SVG_PREFIX}') === 0) byPath = b;
      }
    }
    if (byTitle) return { el: byTitle, how: (byTitle.getAttribute('title') || ${JSON.stringify(LABELS.addToChart.en[0])}).trim() };
    if (byText)  return { el: byText,  how: byText.textContent.trim() };
    if (byPath)  return { el: byPath,  how: ${JSON.stringify(LABELS.addToChart.en[0] + ' (icon)')} };
    return null;
  })()
`;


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
// the "Products" menu. Never clicks while the editor is already on screen (that would close it).
// Returns a promise on the Products path, so evaluate it with awaitPromise.
export const CLICK_PINE_BUTTON = `
  (function() {
    var onScreen = ${ON_SCREEN_JS};
    var isOpen = function() {
      return [...document.querySelectorAll('.monaco-editor.pine-editor-monaco, [data-qa-id="pine-script-title-button"]')]
        .some(onScreen);
    };
    if (isOpen()) return;
    var btn = document.querySelector(${JSON.stringify(`[aria-label="${LABELS.pine.en[0]}"]`)})
      || document.querySelector('[data-name="pine-dialog-button"]');
    if (btn) { btn.click(); return; }
    var sleep = function(ms) { return new Promise(function(r) { setTimeout(r, ms); }); };
    return (async function() {
      // The editor may already be loading (opened through TradingView's own API).
      for (var i = 0; i < 10; i++) { await sleep(200); if (isOpen()) return; }
      var products = document.querySelector(${JSON.stringify(words('products').map(w => `button[aria-label="${w}"]`).join(', '))});
      if (!products) return;
      products.click();
      var want = new RegExp(${JSON.stringify(menuSource('pineEditor'))}, 'i');
      for (var j = 0; j < 10; j++) {
        await sleep(200);
        var items = document.querySelectorAll('[role="menuitem"], [data-name="menu-inner"] *, [class*="menuBox"] *');
        for (var k = 0; k < items.length; k++) {
          var e = items[k];
          if (e.offsetParent !== null && want.test((e.textContent || '').trim())) { e.click(); return; }
        }
      }
      products.click(); // entry not found: close the menu again
    })();
  })()
`;

// Monaco is ready only when the editor is on screen; hidden copies exist while it is closed.
const EDITOR_READY_JS = `(function() { var m = ${FIND_MONACO}; return !!(m && m.onScreen); })()`;

/**
 * Opens the Pine Editor panel and waits for Monaco to become available.
 * Returns true if editor is accessible, false on timeout.
 */
export async function ensurePineEditorOpen() {
  const already = await evaluate(EDITOR_READY_JS);
  if (already) return true;

  await evaluate(OPEN_EDITOR);
  await evaluateAsync(CLICK_PINE_BUTTON);

  // Up to 30s: the first open after TradingView starts loads the editor
  // component and Monaco, which can take well over 10s on 3.4.x.
  let remounted = false;
  for (let i = 0; i < 150; i++) {
    await new Promise(r => setTimeout(r, 200));
    const ready = await evaluate(EDITOR_READY_JS);
    if (ready) return true;
    // Stale mount: Monaco DOM is present but its subtree carries no React
    // fiber keys, so FIND_MONACO can never succeed against it. Hide the bar
    // and reopen once to force a fresh React-attached mount.
    if (!remounted && i >= 15) {
      const zombie = await evaluate(`[...document.querySelectorAll('.monaco-editor.pine-editor-monaco')].some(${ON_SCREEN_JS})`);
      if (zombie) {
        await evaluate(`
          (function() {
            var bwb = window.TradingView && window.TradingView.bottomWidgetBar;
            if (bwb && typeof bwb.hide === 'function') bwb.hide();
          })()
        `);
        await new Promise(r => setTimeout(r, 400));
        await evaluate(OPEN_EDITOR);
        // Consume the one-shot only on an actual remount attempt, so a
        // slow first mount that turns out fiber-less can still be recovered.
        remounted = true;
      }
    }
  }
  return false;
}

// ── Editor state + safe UI helpers ──
//
// TradingView's Pine Editor holds ONE buffer bound to ONE script (saved or "Untitled script").
// Monaco setValue() on that buffer does not change the binding, so a naive "set source" or
// "open" silently replaces whatever script is bound — and a later Save writes it to the cloud
// under that script's name. Everything below exists to make that impossible by accident:
// read the binding first, refuse to clobber, and drive TradingView's own menu for new/open/save.

const delay = (ms) => new Promise(r => setTimeout(r, ms));

// TradingView's blank strategy template is longer than the other blank templates, so it is
// recognised by its exact shape. Anything added or changed makes it user work.
const BLANK_STRATEGY_TEMPLATE = new RegExp([
  /^(?:\/\/ This Pine Script[^\n]*\n)?(?:\/\/ © [^\n]*\n)?\n?\/\/@version=6\n/,
  /strategy\((["'])(?:TITLES)\1, overlay=true, fill_orders_on_standard_ohlc = true\)\n\n/,
  /longCondition = ta\.crossover\(ta\.sma\(close, 14\), ta\.sma\(close, 28\)\)\n/,
  /if \(longCondition\)\n {4}strategy\.entry\("[^"\n]*", strategy\.long\)\n\n/,
  /shortCondition = ta\.crossunder\(ta\.sma\(close, 14\), ta\.sma\(close, 28\)\)\n/,
  /if \(shortCondition\)\n {4}strategy\.entry\("[^"\n]*", strategy\.short\)\n*$/,
].map(part => part.source).join('').replace('TITLES', [...LABELS.myStrategy.en, ...LABELS.myStrategy.zhHant].map(escapeRe).join('|')));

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
    var value = m ? m.editor.getValue() : null;
    var norm = value === null ? '' : value.replace(/\\r\\n/g, '\\n');
    var lineCount = value === null ? null : norm.split('\\n').length;
    var isUntitled = !title || new RegExp(${JSON.stringify(UNTITLED_SOURCE)}, 'i').test(title);
    // Title declared by the script itself: indicator("...") / strategy("...") / library("...")
    var tm = norm.match(/^[ \\t]*(indicator|strategy|library)\\s*\\(\\s*(["'])([^"'\\n]*)\\2/m);
    var scriptTitle = tm ? tm[3] : null;
    // TradingView's blank templates: a default title and a handful of lines. Not user work.
    var pristine = isUntitled && lineCount !== null &&
      ((lineCount <= 12 && ${JSON.stringify(DEFAULT_SCRIPT_TITLES)}.indexOf(scriptTitle) !== -1) ||
       new RegExp(${JSON.stringify(BLANK_STRATEGY_TEMPLATE.source)}).test(norm));
    // A saved script reports "Unsaved version" once modified. An untitled script has no version
    // selector, so for it "unsaved" means: holds something other than the blank template.
    var isUnsavedVersion = new RegExp(${JSON.stringify(exactSource('unsavedVersion'))}, 'i').test(versionLabel || '');
    var unsaved = isUntitled ? !pristine : (isUnsavedVersion || saveUnsaved);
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
    var els = document.querySelectorAll('[class*="nameButton"]');
    for (var i = 0; i < els.length; i++) { if (els[i].offsetParent !== null) { els[i].click(); return true; } }
    return false;
  })()
`;

const MENU_ITEM_SELECTOR = '[role="menuitem"], [class*="menu"] [class*="item"], [class*="popup"] [class*="item"], [class*="dropdown"] [class*="item"]';

// Finds the first visible menu row for a label (any language); English also matches by prefix,
// as before. mode: 'click' → clicks it, returns its text
//             mode: 'rect'  → returns its centre {x,y} (for real pointer events / hover flyouts)
export const menuItemJS = (key, mode) => `
  (function() {
    var exact = new RegExp(${JSON.stringify(menuSource(key))}, 'i');
    var prefixes = ${JSON.stringify(LABELS[key].en)};
    var els = Array.prototype.filter.call(document.querySelectorAll(${JSON.stringify(MENU_ITEM_SELECTOR)}), function(e) { return e.offsetParent !== null; });
    var text = function(e) { return (e.textContent || '').trim(); };
    var e = els.find(function(x) { return exact.test(text(x)); }) ||
      els.find(function(x) { return prefixes.some(function(p) { return text(x).indexOf(p) === 0; }); });
    if (!e) return null;
    ${mode === 'click'
      ? 'var s = text(e); e.click(); return s;'
      : 'var r = e.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 };'}
  })()
`;

// Centre of the first visible leaf-ish element inside an open menu whose trimmed text is the label.
// The search stays inside menus because Chinese labels repeat elsewhere (the toolbar's Indicators
// button is also "指標"). English falls back to the whole page, as before.
export const flyoutItemRectJS = (key) => `
  (function() {
    var find = function(roots, want) {
      for (var r = 0; r < roots.length; r++) {
        var els = roots[r].querySelectorAll('*');
        for (var i = 0; i < els.length; i++) {
          var e = els[i];
          if (e.children.length > 4 || e.offsetParent === null) continue;
          if (want.indexOf((e.textContent || '').trim()) !== -1) {
            var box = e.getBoundingClientRect();
            if (box.width > 0 && box.height > 0) return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
          }
        }
      }
      return null;
    };
    return find(document.querySelectorAll('[data-name="menu-inner"], [role="menu"], [class*="menuBox"]'), ${JSON.stringify(words(key))})
      || find([document], ${JSON.stringify(LABELS[key].en)});
  })()
`;

const DIALOG_INFO_JS = `
  (function() {
    var out = [];
    var ds = document.querySelectorAll('[role="dialog"]');
    for (var i = 0; i < ds.length; i++) {
      var d = ds[i];
      if (d.offsetParent === null) continue;
      var inputs = [], ins = d.querySelectorAll('input');
      for (var j = 0; j < ins.length; j++) if (ins[j].offsetParent !== null) inputs.push({ placeholder: ins[j].placeholder || '', value: String(ins[j].value || '').slice(0, 80) });
      var buttons = [], bs = d.querySelectorAll('button');
      for (var k = 0; k < bs.length; k++) if (bs[k].offsetParent !== null) buttons.push((bs[k].textContent || '').trim().slice(0, 30) || ('[' + (bs[k].getAttribute('aria-label') || '') + ']'));
      var picker = !!(d.matches('[data-name="open-user-script-dialog"]') || d.querySelector('[data-name="open-user-script-dialog"]'));
      out.push({ text: (d.textContent || '').trim().slice(0, 120), inputs: inputs, buttons: buttons, script_picker: picker });
    }
    return out;
  })()
`;

// Clicks the first visible button in any open dialog whose text/aria-label matches the regex source
const clickDialogButtonJS = (regexSource) => `
  (function() {
    var re = new RegExp(${JSON.stringify(regexSource)}, 'i');
    var ds = document.querySelectorAll('[role="dialog"]');
    for (var i = 0; i < ds.length; i++) {
      var d = ds[i];
      if (d.offsetParent === null) continue;
      var bs = d.querySelectorAll('button');
      for (var k = 0; k < bs.length; k++) {
        var b = bs[k];
        if (b.offsetParent === null) continue;
        var t = (b.textContent || '').trim(), aria = b.getAttribute('aria-label') || '';
        var s = (t + ' ' + aria).trim();
        if (re.test(s) || re.test(t) || re.test(aria)) { b.click(); return s; }
      }
    }
    return null;
  })()
`;

const setDialogInputJS = (value) => `
  (function() {
    var ins = document.querySelectorAll('[role="dialog"] input');
    for (var i = 0; i < ins.length; i++) {
      var inp = ins[i];
      if (inp.offsetParent === null) continue;
      var setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
      inp.focus();
      setter.call(inp, ${JSON.stringify(value)});
      inp.dispatchEvent(new Event('input', { bubbles: true }));
      inp.dispatchEvent(new Event('change', { bubbles: true }));
      return inp.value;
    }
    return null;
  })()
`;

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

async function openDialogs() {
  return (await evaluate(DIALOG_INFO_JS)) || [];
}

/**
 * Which script is the editor bound to, and does it have unsaved changes?
 * Read this before any operation that replaces the buffer.
 */
export async function getEditorState() {
  const editorReady = await ensurePineEditorOpen();
  if (!editorReady) throw new Error('Could not open Pine Editor.');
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
  const editorReady = await ensurePineEditorOpen();
  if (!editorReady) throw new Error('Could not open Pine Editor or Monaco not found in React fiber tree.');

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


export async function compile() {
  const editorReady = await ensurePineEditorOpen();
  if (!editorReady) throw new Error('Could not open Pine Editor.');

  const clicked = await evaluate(`
    (function() {
      var found = ${FIND_RUN_BUTTON};
      if (!found) return null;
      found.el.click();
      return found.how;
    })()
  `);

  if (!clicked) {
    const c = await getClient();
    await c.Input.dispatchKeyEvent({ type: 'keyDown', modifiers: 2, key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
    await c.Input.dispatchKeyEvent({ type: 'keyUp', key: 'Enter', code: 'Enter' });
  }

  await new Promise(r => setTimeout(r, 2000));
  return { success: true, button_clicked: clicked || 'keyboard_shortcut', source: 'dom_fallback' };
}

export async function getErrors() {
  const editorReady = await ensurePineEditorOpen();
  if (!editorReady) throw new Error('Could not open Pine Editor.');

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

/**
 * Save the bound script through the editor's own menu (title control → "Save script").
 * Ctrl+S via CDP is not honoured on macOS (TradingView binds ⌘S and needs editor focus), and the
 * toolbar save button is a hidden element — the menu item is the path that reliably works.
 * For an untitled script TradingView opens a name dialog; `name` overrides its pre-filled value.
 * Reports success only when the version selector no longer shows "Unsaved version".
 */
export async function save({ name } = {}) {
  const before = await getEditorState();

  await openTitleMenu();
  const clicked = await evaluate(menuItemJS('saveScript', 'click'));
  if (!clicked) {
    await pressEscape();
    throw new Error('"Save script" not found in the Pine Editor menu (TradingView UI may have changed). Nothing was saved.');
  }
  await delay(800);

  // Untitled scripts get a "Save script" name dialog
  let dialogHandled = false;
  const nameDialog = (await openDialogs()).find(d => d.inputs.length >= 1);
  if (nameDialog) {
    if (name) await evaluate(setDialogInputJS(name));
    const confirmed = await evaluate(clickDialogButtonJS(exactSource('save', 'saveScript', 'ok')));
    if (!confirmed) throw new Error('The Save dialog appeared but its Save button was not found — the dialog is still open.');
    dialogHandled = true;
  }

  let after = null;
  for (let i = 0; i < 30; i++) {
    await delay(200);
    after = await evaluate(EDITOR_STATE_JS);
    if (after && !after.unsaved && after.version_label && !new RegExp(exactSource('unsavedVersion'), 'i').test(after.version_label)) break;
  }
  const saved = !!(after && !after.unsaved);

  return {
    success: saved,
    action: dialogHandled ? 'saved_with_dialog' : 'menu_save_script',
    title: after?.title ?? before.title,
    version_label: after?.version_label ?? null,
    was_unsaved: before.unsaved,
    ...(saved ? {} : { error: 'Save did not register — the version selector still shows "Unsaved version". Check the editor for an error message.' }),
  };
}

export async function getConsole() {
  const editorReady = await ensurePineEditorOpen();
  if (!editorReady) throw new Error('Could not open Pine Editor.');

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

export async function smartCompile() {
  const editorReady = await ensurePineEditorOpen();
  if (!editorReady) throw new Error('Could not open Pine Editor.');

  const studiesBefore = await evaluate(`
    (function() {
      try {
        var chart = window.TradingViewApi._activeChartWidgetWV.value();
        if (chart && typeof chart.getAllStudies === 'function') return chart.getAllStudies().length;
      } catch(e) {}
      return null;
    })()
  `);

  const buttonClicked = await evaluate(`
    (function() {
      var found = ${FIND_RUN_BUTTON};
      if (!found) return null;
      found.el.click();
      return found.how;
    })()
  `);

  if (!buttonClicked) {
    const c = await getClient();
    await c.Input.dispatchKeyEvent({ type: 'keyDown', modifiers: 2, key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
    await c.Input.dispatchKeyEvent({ type: 'keyUp', key: 'Enter', code: 'Enter' });
  }

  await new Promise(r => setTimeout(r, 2500));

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

  const studiesAfter = await evaluate(`
    (function() {
      try {
        var chart = window.TradingViewApi._activeChartWidgetWV.value();
        if (chart && typeof chart.getAllStudies === 'function') return chart.getAllStudies().length;
      } catch(e) {}
      return null;
    })()
  `);

  const studyAdded = (studiesBefore !== null && studiesAfter !== null) ? studiesAfter > studiesBefore : null;

  return {
    success: true,
    button_clicked: buttonClicked || 'keyboard_shortcut',
    has_errors: errors?.length > 0,
    errors: errors || [],
    study_added: studyAdded,
  };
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
    after = await evaluate(EDITOR_STATE_JS);
    if (after && after.is_untitled && after.line_count !== null && after.line_count < 20) {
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

  await openTitleMenu();
  const clicked = await evaluate(menuItemJS('openScript', 'click'));
  if (!clicked) {
    await pressEscape();
    throw new Error('"Open script…" not found in the Pine Editor menu (TradingView UI may have changed). Nothing was changed.');
  }

  const isPicker = d => d.script_picker || new RegExp(containsSource('openMyScript'), 'i').test(d.text);
  let dialogSeen = false;
  for (let i = 0; i < 20; i++) {
    await delay(200);
    if ((await openDialogs()).some(isPicker)) { dialogSeen = true; break; }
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

  let after = null;
  for (let i = 0; i < 25; i++) {
    await delay(200);
    // If TradingView asks about discarding unsaved changes, honour force; otherwise leave it for the user.
    const prompt = (await openDialogs()).find(d => !d.script_picker && new RegExp(containsSource('unsavedPrompt'), 'i').test(d.text));
    if (prompt) {
      if (!force) throw new Error('TradingView is asking about unsaved changes — dialog left open for you to decide.');
      await evaluate(clickDialogButtonJS(exactSource('dontSave')));
    }
    after = await evaluate(EDITOR_STATE_JS);
    if (after && after.title === match.name && await sourceMatches()) break;
  }

  if ((await openDialogs()).some(isPicker)) {
    const closed = await evaluate(`(function() { var b = document.querySelector('[data-name="open-user-script-dialog"] [data-qa-id="close"]'); if (b) b.click(); return !!b; })()`);
    if (!closed) await evaluate(clickDialogButtonJS(containsSource('closeMenu')));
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
