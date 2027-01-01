/** The practice window's local web server: 127.0.0.1 only, nothing else may drive it. */
import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { createActions, explain, PanelError } from './actions.js';
import { resolveContext } from './view.js';

export const APP = 'tv-replay-panel';
export const DEFAULT_PORT = 47923;

const POSTS = new Set(['start', 'next', 'finish', 'remember', 'again', 'show']);
const LOCAL = new Set(['remember', 'again', 'show']);

export async function startPanel({ port = DEFAULT_PORT, dir, bank, actions } = {}) {
  const context = resolveContext({ dir, bank });
  const act = actions || createActions(context);
  const token = randomBytes(24).toString('hex');
  const page = await readFile(new URL('./page.html', import.meta.url), 'utf8');
  let busy = false;
  let origin, host;

  const send = (res, status, body) => {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    res.end(JSON.stringify(body));
  };
  const state = async () => ({ ...await act.view(), busy });

  async function handle(req, res) {
    // A page of another site resolving to 127.0.0.1 has its own name in Host.
    if (req.headers.host !== host) return send(res, 403, { error: 'forbidden' });
    const path = req.url.split('?')[0];
    if (req.method === 'GET' && path === '/') {
      const nonce = randomBytes(16).toString('base64');
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-frame-options': 'DENY',
        'content-security-policy': `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`,
      });
      return res.end(page.replaceAll('__NONCE__', nonce).replace('__TOKEN__', token));
    }
    if (req.method === 'GET' && path === '/api/ping') return send(res, 200, { app: APP });
    const name = path.startsWith('/api/') ? path.slice(5) : '';
    const read = req.method === 'GET' && name === 'state';
    if (!read && !(req.method === 'POST' && POSTS.has(name))) return send(res, 404, { error: 'not found' });
    if (req.headers['x-panel-token'] !== token || (!read && req.headers.origin !== origin))
      return send(res, 403, { error: '這個視窗的權杖不對（程式重開過？）。請重新整理視窗。' });
    try {
      if (read) return send(res, 200, await state());
      let raw = '';
      for await (const chunk of req) {
        raw += chunk;
        if (raw.length > 10000) return send(res, 413, { error: 'too large' });
      }
      let body;
      try { body = JSON.parse(raw || '{}'); } catch { body = null; }
      if (!body || typeof body !== 'object') return send(res, 400, { error: 'bad request' });
      // One action at a time: a second press is refused, never queued.
      if (busy) return send(res, 409, { error: '上一個動作還在跑，這次沒有做任何事。' });
      busy = true;
      try { await act[name](body); }
      finally { busy = false; }
      return send(res, 200, { state: await state() });
    } catch (error) {
      let now = null;
      try { now = await state(); } catch { /* the message below says what is wrong */ }
      const out = error.panel ? explain(error) : explain(error.message?.startsWith('panel: ')
        ? new PanelError(`讀不到本機檔案：${error.message.slice(7)}`) : error);
      return send(res, LOCAL.has(name) || read ? 400 : 409, { ...out, ...(now && { state: now }) });
    }
  }

  const server = createServer((req, res) => { handle(req, res).catch(() => { if (!res.headersSent) send(res, 500, { error: 'internal error' }); else res.end(); }); });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  const bound = server.address().port;
  host = `127.0.0.1:${bound}`;
  origin = `http://${host}`;
  return { server, url: `${origin}/`, token, port: bound };
}

/** A narrow app window in Chrome, else Edge; else the default browser. macOS only. */
export function openWindow(url, run = spawnSync) {
  const narrow = app => run('open', ['-na', app, '--args', `--app=${url}`, '--window-size=420,900'], { stdio: 'ignore' }).status === 0;
  if (!narrow('Google Chrome') && !narrow('Microsoft Edge')) run('open', [url], { stdio: 'ignore' });
}

async function running(port) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/ping`, { signal: AbortSignal.timeout(2000) });
    return (await res.json()).app === APP;
  } catch { return false; }
}

/** Starts the panel, or only opens the window when it is already running. */
export async function runPanel({ port = DEFAULT_PORT, open = false, ...options } = {}, openUrl = openWindow) {
  try {
    const panel = await startPanel({ port, ...options });
    if (open) openUrl(panel.url);
    return { ...panel, already_running: false };
  } catch (e) {
    if (e.code !== 'EADDRINUSE') throw e;
    if (!await running(port)) throw new Error(`埠 ${port} 被別的程式占用，重播練習視窗沒有啟動。可用 TV_PANEL_PORT 換一個埠。`, { cause: e });
    const url = `http://127.0.0.1:${port}/`;
    if (open) openUrl(url);
    return { url, already_running: true };
  }
}
