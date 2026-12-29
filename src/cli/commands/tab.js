import { register } from '../router.js';
import * as core from '../../core/tab.js';

register('tab', {
  description: 'Tab management (list, new, close, switch)',
  subcommands: new Map([
    ['list', {
      description: 'List all open chart tabs',
      handler: () => core.list(),
    }],
    ['new', {
      description: 'Open a new chart tab',
      options: {
        layout: { type: 'string', short: 'l', description: '"new" for a blank new layout, or a saved layout name; omit to stay on the layout picker' },
        name: { type: 'string', short: 'n', description: 'Name for the new layout (with --layout new)' },
      },
      handler: (opts) => core.newTab({ layout: opts.layout, name: opts.name }),
    }],
    ['close', {
      description: 'Close the current tab',
      handler: () => core.closeTab(),
    }],
    ['switch', {
      description: 'Switch to a tab by index',
      handler: (opts, positionals) => {
        if (positionals[0] === undefined) throw new Error('Index required. Usage: tv tab switch 0');
        return core.switchTab({ index: positionals[0] });
      },
    }],
  ]),
});
