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
        all: { type: 'boolean', description: 'Not supported: refused, nothing is deleted' },
        id: { type: 'string', description: 'Alert id(s) to delete, comma-separated (from alert list)' },
      },
      // Anything that is not a plain number is passed on as is, so core rejects the whole batch.
      handler: (opts) => core.deleteAlerts({
        delete_all: opts.all,
        alert_ids: opts.id
          ? String(opts.id).split(',').map((s) => (/^\s*\d+\s*$/.test(s) ? Number(s) : s))
          : undefined,
      }),
    }],
  ]),
});
