import { runGuard, systemGuardDeps } from '../guard/guard.ts';

const code = await runGuard(process.argv.slice(2), await systemGuardDeps());
process.exit(code);
