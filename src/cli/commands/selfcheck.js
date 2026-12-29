import { register, EXIT_CODE } from '../router.js';
import { selfcheck } from '../../core/selfcheck.js';

register('selfcheck', {
  description: 'Read-only check that the interface elements each feature needs can be found (exit 1 if any is missing)',
  handler: async () => {
    const result = await selfcheck();
    return { ...result, [EXIT_CODE]: result.success ? 0 : 1 };
  },
});
