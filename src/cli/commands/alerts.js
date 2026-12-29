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
        condition: opts.condition || 'crossing',
        message: opts.message,
        expiration_days: opts.days ? Number(opts.days) : undefined,
        symbol: opts.symbol,
      }),
    }],
    ['delete', {
      description: 'Delete alerts',
      options: {
        all: { type: 'boolean', description: 'Delete all alerts' },
        expect: { type: 'string', description: 'With --all: how many alerts you expect to delete' },
        id: { type: 'string', description: 'Alert id to delete (from alert list)' },
      },
      handler: (opts) => core.deleteAlerts({
        delete_all: opts.all,
        expected_count: typeof opts.expect === 'string' && /^\d+$/.test(opts.expect) ? Number(opts.expect) : undefined,
        alert_id: opts.id ? Number(opts.id) : undefined,
      }),
    }],
  ]),
});
