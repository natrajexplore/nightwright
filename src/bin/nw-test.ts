import { startFakeUpstream } from '../upstream/fake-upstream.ts';
import { runConfinedTests } from '../worker/confined-tests.ts';
import { createSpawnRunner } from '../worker/coverage.ts';

const options = {
  env: { PATH: process.env['PATH'] ?? '', HOME: process.env['HOME'] ?? '' },
  startUpstream: (hosts: readonly string[]) => startFakeUpstream({ hosts, now: () => performance.now() }),
};
process.exit(await runConfinedTests(process.cwd(), options, createSpawnRunner(), (text) => process.stderr.write(text)));
