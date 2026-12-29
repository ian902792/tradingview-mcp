/**
 * Guard: interface text must be matched through src/core/labels.js, so no match is English-only.
 * A new finding means: add the word (with its Traditional Chinese) to labels.js, or use a
 * language-independent selector. Only text that is not TradingView interface text goes in ALLOWED.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join, relative } from 'node:path';
import { LABELS } from '../src/core/labels.js';

const SRC = fileURLToPath(new URL('../src', import.meta.url));
const files = readdirSync(SRC, { recursive: true }).filter(f => f.endsWith('.js'))
  .map(f => f.replaceAll('\\', '/')).filter(f => f !== 'core/labels.js');

// Interface words as TradingView writes them (capitalised or several words); lower-case single
// words such as 'ok' or 'indicator' are identifiers in this code.
const english = Object.values(LABELS).flatMap(l => l.en).filter(w => /[A-Z ]/.test(w));

const RULES = [
  // A quoted string that is one of the known interface words.
  ['label word', /(['"`])((?:(?!\1)[^\\\n])+)\1/g, m => english.includes(m[2])],
  // Attribute selectors on translated attributes with a literal value.
  ['translated attribute', /\[(?:aria-label|title|placeholder|data-tooltip)[*^$]?=\\?["']([^"'$+\\]*[A-Za-z\u4e00-\u9fff][^"'$+\\]*)/g, () => true],
  // Element text compared with a literal.
  ['text comparison', /(?:textContent|innerText|getAttribute\([^)]*\))[^;\n]{0,60}?(?:===?\s*|\.(?:includes|indexOf|startsWith|match)\(\s*)(['"/])([^'"/\n]*[A-Za-z\u4e00-\u9fff][^'"/\n]*)\1/g, m => !['true', 'false'].includes(m[2])],
  // A regex literal with a word in it, used to test something.
  ['regex literal', /\/(?![/*\s])((?:\\.|\[[^\]\n]*\]|[^/\\\n[])+)\/[a-z]*\.test\(/g, m => /[A-Za-z]{3,}|[\u4e00-\u9fff]/.test(m[1].replace(/\\[a-zA-Z]/g, ''))],
];

// [file, matched text contains, why it is not TradingView interface text (or needs no translation)]
const URL_CHECK = 'matches a CDP target URL, not interface text';
const CONNECTION = 'matches our own error messages to pick an exit code';
const DOM_DATA = 'CSS class names and markup of the depth panel, which are not translated';
const ALLOWED = [
  ['connection.js', 'window\\/index', URL_CHECK],
  ['connection.js', 'tradingview\\.com', URL_CHECK],
  ['connection.js', 'timed out', CONNECTION],
  ['layout-safety.js', 'tradingview\\.com', URL_CHECK],
  ['core/tab.js', 'tradingview\\.com', URL_CHECK],
  ['core/tab.js', 'window\\/index', URL_CHECK],
  ['core/tab.js', 'New tab', 'output: title this tool gives a tab with no tab bar entry'],
  ['cli/router.js', 'ECONNREFUSED', CONNECTION],
  ['core/stream.js', 'ECONNREFUSED', CONNECTION],
  ['core/data.js', 'csv', 'checks the caller\'s file path'],
  ['core/data.js', 'bid|buy', DOM_DATA],
  ['core/data.js', 'ask|sell', DOM_DATA],
  ['core/health.js', 'TradingView\\.', 'matches a Windows package folder name'],
  ['core/pine.js', 'unsaved/', 'CSS class name of the save button'],
  ['core/pine.js', 'error|warning|info', 'CSS class names of console rows'],
  ['core/pine.js', '/error/i', 'CSS class name of a console row'],
  ['core/pine.js', '/warn/i', 'CSS class name of a console row'],
  ['core/pine.js', 'RUN_BUTTON_SVG_PREFIX', 'SVG path of the add-to-chart icon'],
  ['core/pine.js', 'MyLibrary', 'source of the blank library template, the same in every language'],
  ['core/pine.js', 'Mozilla Public License', 'licence comment in Pine source'],
  ['core/selfcheck.js', 'zh[-_]', 'matches the page language code'],
];

function findings() {
  const out = [];
  for (const file of files) {
    const lines = readFileSync(join(SRC, file), 'utf8').split('\n');
    lines.forEach((line, i) => {
      if (/^\s*(\/\/|\*|\/\*)/.test(line)) return;
      for (const [rule, pattern, hit] of RULES) {
        for (const m of line.matchAll(pattern)) {
          if (hit(m)) out.push({ file, line: i + 1, rule, text: m[0] });
        }
      }
    });
  }
  return out;
}

const allowed = f => ALLOWED.some(([file, text]) => f.file === file && f.text.includes(text));

test('no interface text is matched outside labels.js', () => {
  const bad = findings().filter(f => !allowed(f)).map(f => `${relative('.', join('src', f.file))}:${f.line} [${f.rule}] ${f.text}`);
  assert.deepEqual(bad, []);
});

test('every ALLOWED entry is still needed and has a reason', () => {
  const found = findings();
  for (const [file, text, reason] of ALLOWED) {
    assert.ok(reason, `${file}: ${text} needs a reason`);
    assert.ok(found.some(f => f.file === file && f.text.includes(text)), `stale entry: ${file} ${text}`);
  }
});

test('the guard catches English-only matching', () => {
  const samples = [`menuItemJS('Save script', 'click')`, `querySelector('[aria-label="Settings"]')`,
    `if (b.textContent.trim() === 'Apply') b.click()`, `if (/remove alert/i.test(text)) b.click()`];
  for (const s of samples) {
    assert.ok(RULES.some(([, pattern, hit]) => [...s.matchAll(pattern)].some(hit)), s);
  }
});

test('every label has English and a Traditional Chinese list', () => {
  for (const [key, label] of Object.entries(LABELS)) {
    assert.ok(label.en.length, key);
    assert.ok(Array.isArray(label.zhHant), key);
  }
});
