/** `tv replay panel --embed [--background]`. Exit code 3: the practice tab has to be opened. */
import { spawn } from 'node:child_process';
import { open, mkdir, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { runEmbed, NoTabError, CONTROL_PORT } from './embed.js';
import { explain } from './actions.js';
import { drillDir } from './view.js';

const START_MS = 60000;
const failure = (error, code) => ({ success: false, error, code });

async function foreground(opts) {
  const report = message => { if (process.send && process.connected) process.send(message, () => {}); };
  const controller = new AbortController();
  const abort = () => controller.abort();
  for (const name of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(name, abort);
  let panel;
  try {
    panel = await runEmbed({
      controlPort: Number(process.env.TV_PANEL_EMBED_PORT) || CONTROL_PORT,
      bank: opts.bank,
      signal: controller.signal,
      log: line => console.error(`${new Date().toISOString()} ${line}`),
    });
  } catch (e) {
    const out = e instanceof NoTabError ? failure(e.message, 3) : failure(explain(e).error, 1);
    // explain() hides numbers; the reason a start failed is also in the log.
    if (out.code === 1) console.error(`${new Date().toISOString()} ${String(e.message).replace(/\d/g, '#')}`);
    report(out);
    return out;
  }
  if (panel.already_running) {
    report({ success: true, already_running: true });
    return { success: true, already_running: true };
  }
  report({ success: true, already_running: false });
  await panel.stopped;
  return { success: true, stopped: true };
}

// Starts the same command detached from this terminal and waits for its first answer.
async function background(opts) {
  const dir = drillDir();
  await mkdir(dir, { recursive: true });
  const logPath = join(dir, 'embed.log');
  // Appended: a second start must not empty the running one's log.
  const log = await open(logPath, 'a');
  const cli = fileURLToPath(new URL('../cli/index.js', import.meta.url));
  const child = spawn(process.execPath, [cli, 'replay', 'panel', '--embed', ...(opts.bank ? ['--bank', opts.bank] : [])],
    { detached: true, stdio: ['ignore', log.fd, log.fd, 'ipc'] });
  const answer = await new Promise(resolve => {
    let late = false;
    let timer = setTimeout(() => {
      // It gets the chance to take out what it put in the page.
      late = true;
      child.kill('SIGTERM');
      timer = setTimeout(() => child.kill('SIGKILL'), 15000);
    }, START_MS);
    const first = out => { clearTimeout(timer); resolve(out); };
    const ended = () => first(failure(late ? '面板太久沒有啟動完成，已停止。' : '面板程式提早結束了。', 1));
    child.once('message', out => { if (!late) first(out); });
    child.once('error', e => first(failure(explain(e).error, 1)));
    child.once('exit', ended);
  });
  await log.close();
  child.removeAllListeners('exit');
  if (child.connected) child.disconnect();
  child.unref();
  if (!answer.success) {
    const tail = (await readFile(logPath, 'utf8').catch(() => '')).trim().split('\n').slice(-3);
    return { ...answer, log: logPath, recent: tail };
  }
  return { ...answer, log: logPath };
}

export const embed = opts => (opts.background ? background(opts) : foreground(opts));
