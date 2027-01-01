import { register, EXIT_CODE } from '../router.js';
import * as core from '../../core/replay.js';
import * as drill from '../../core/replay-drill.js';

register('replay', {
  description: 'Replay mode controls',
  subcommands: new Map([
    ['start', {
      changesChart: true,
      description: 'Start replay mode',
      options: {
        date: { type: 'string', short: 'd', description: 'Start date (YYYY-MM-DD)' },
      },
      handler: (opts) => core.start({ date: opts.date }),
    }],
    ['drill-start', {
      changesChart: true,
      description: 'Drill: load a question and open replay at its date',
      options: {
        file: { type: 'string', short: 'f', description: 'questions.json or one question JSON' },
        id: { type: 'string', description: 'Question id in the bank, e.g. Q01' },
        symbol: { type: 'string' }, date: { type: 'string' }, pivot: { type: 'string' }, stop: { type: 'string' }, close: { type: 'string' },
        future: { type: 'string', description: 'future_daily.json path' },
        'log-path': { type: 'string', description: 'Record file (JSONL)' },
        rerun: { type: 'boolean', description: 'Run a recorded question again' },
      },
      handler: (opts) => drill.start({ ...opts, log_path: opts['log-path'] }),
    }],
    ['drill-next', {
      changesChart: true,
      description: 'Drill: fast-forward to the next event',
      options: {
        decision: { type: 'string', description: 'Decision at the previous stop' },
        reason: { type: 'string', description: 'Why' },
        'wait-play': { type: 'boolean', description: 'Wait for the play button first (overshoots a few bars; 要準確停點請用 drill-next)' },
        'wait-seconds': { type: 'string', description: 'Default 300' },
      },
      handler: (opts) => drill.next({ decision: opts.decision, reason: opts.reason, wait_play: opts['wait-play'], wait_seconds: opts['wait-seconds'] }),
    }],
    ['drill-finish', {
      description: 'Drill: save the record',
      options: {
        decision: { type: 'string' }, reason: { type: 'string' },
        incomplete: { type: 'boolean', description: 'Save what the last stop saw, marked incomplete' },
        decisions: { type: 'string', description: 'JSON array [{stop,decision,reason}]' },
      },
      handler: (opts) => drill.finish(opts),
    }],
    ['panel', {
      description: 'Drill practice window (local web page), or --embed: a panel inside the practice tab',
      options: {
        port: { type: 'string', description: 'Default 47923 (or TV_PANEL_PORT)' },
        open: { type: 'boolean', description: 'Open the window' },
        bank: { type: 'string', description: 'Folder with questions.json and the answer files' },
        embed: { type: 'boolean', description: 'Put the panel inside the "STL 重播練習" tab; runs until it is closed' },
        background: { type: 'boolean', description: 'With --embed: return once the panel is up, keep running' },
      },
      handler: async (opts) => {
        if (opts.embed) {
          const { embed } = await import('../../panel/embed-cli.js');
          const { code, ...result } = await embed(opts);
          return code ? { ...result, [EXIT_CODE]: code } : result;
        }
        const { runPanel } = await import('../../panel/server.js');
        const panel = await runPanel({ port: Number(opts.port || process.env.TV_PANEL_PORT) || undefined, open: !!opts.open, bank: opts.bank });
        if (panel.already_running) return { success: true, url: panel.url, already_running: true };
        console.log(`重播練習視窗：${panel.url}\n關掉這個終端機視窗就停止。`);
        return new Promise(() => {}); // serve until the terminal closes
      },
    }],
    ['step', {
      changesChart: true,
      description: 'Advance one bar in replay',
      handler: () => core.step(),
    }],
    ['stop', {
      changesChart: true,
      description: 'Stop replay and return to realtime',
      handler: () => core.stop(),
    }],
    ['status', {
      description: 'Get current replay state',
      handler: () => core.status(),
    }],
    ['autoplay', {
      changesChart: true,
      description: 'Toggle autoplay in replay mode',
      options: {
        speed: { type: 'string', short: 's', description: 'Autoplay delay in ms (lower = faster)' },
      },
      handler: (opts) => core.autoplay({ speed: opts.speed ? Number(opts.speed) : undefined }),
    }],
    ['trade', {
      changesChart: true,
      description: 'Execute a trade in replay mode (buy, sell, close)',
      handler: (opts, positionals) => {
        if (!positionals[0]) throw new Error('Action required. Usage: tv replay trade buy');
        return core.trade({ action: positionals[0] });
      },
    }],
  ]),
});
