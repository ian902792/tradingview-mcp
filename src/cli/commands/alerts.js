import { register } from '../router.js';
import * as core from '../../core/alerts.js';

register('alert', {
  description: 'Alert tools (list, create, delete)',
  subcommands: new Map([
    ['list', {
      description: 'List active alerts',
      handler: () => core.list(),
    }],
    ['create', {
      description: 'Create a price alert',
      options: {
        price: { type: 'string', short: 'p', description: 'Price level' },
        condition: { type: 'string', short: 'c', description: 'Condition: crossing, greater_than, less_than' },
        message: { type: 'string', short: 'm', description: 'Alert message' },
        days: { type: 'string', short: 'd', description: 'Expire after N days (default 30)' },
        symbol: { type: 'string', short: 's', description: 'EXCHANGE:SYMBOL (default: the chart symbol)' },
      },
      handler: (opts) => core.create({
        price: Number(opts.price),
        condition: opts.condition,
        message: opts.message,
        expiration_days: opts.days ? Number(opts.days) : undefined,
        symbol: opts.symbol,
      }),
    }],
    ['delete', {
      description: 'Delete alerts',
      options: {
        id: { type: 'string', description: 'Alert id(s) to delete, comma-separated (from alert list)' },
      },
      handler: (opts) => {
        // The router's lenient parse lets a repeated or swallowed flag hide `--all` or a bad id, so
        // check the raw arguments: nothing, `--id <value>` or `--id=<value>`, and nothing else.
        const raw = process.argv.slice(4); // after: node tv alert delete
        const ok = !raw.length || (raw.length === 1 && raw[0].startsWith('--id=')) || (raw.length === 2 && raw[0] === '--id');
        if (!ok) {
          return { success: false, source: 'internal_api', error: 'Use only --id <id>[,<id>...], once. There is no --all: list the alerts, then delete them by id. Nothing was deleted.' };
        }
        // Anything that is not a plain number is passed on as is, so core rejects the whole batch.
        return core.deleteAlerts({
          alert_ids: opts.id
            ? String(opts.id).split(',').map((s) => (/^\s*\d+\s*$/.test(s) ? Number(s) : s))
            : undefined,
        });
      },
    }],
  ]),
});
