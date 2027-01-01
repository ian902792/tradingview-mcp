/** What both transports (the window's HTTP server, the embedded panel) allow and how. */
import { explain, PanelError } from './actions.js';

export const POSTS = new Set(['start', 'next', 'finish', 'remember', 'again', 'show']);
const LOCAL = new Set(['remember', 'again', 'show']);
export const MAX_BODY = 10000;

/** run('state' | a button's name, body) -> { status, data }. One action at a time. */
export function createDispatcher(act) {
  let running = null;
  const state = async () => ({ ...await act.view(), busy: !!running });

  async function run(name, body) {
    const read = name === 'state';
    if (!read && !POSTS.has(name)) return { status: 404, data: { error: 'not found' } };
    try {
      if (read) return { status: 200, data: await state() };
      if (!body || typeof body !== 'object') return { status: 400, data: { error: 'bad request' } };
      // A second press is refused, never queued.
      if (running) return { status: 409, data: { error: '上一個動作還在跑，這次沒有做任何事。' } };
      running = (async () => act[name](body))();
      try { await running; } finally { running = null; }
      return { status: 200, data: { state: await state() } };
    } catch (error) {
      let now = null;
      try { now = await state(); } catch { /* the message below says what is wrong */ }
      const out = error.panel ? explain(error) : explain(error.message?.startsWith('panel: ')
        ? new PanelError(`讀不到本機檔案：${error.message.slice(7)}`) : error);
      return { status: LOCAL.has(name) || read ? 400 : 409, data: { ...out, ...(now && { state: now }) } };
    }
  }

  return { run, state, get running() { return running; } };
}
