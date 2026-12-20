import { createSpawnRunner, runCoverage } from '../worker/coverage.ts';

process.exit(await runCoverage(process.cwd(), process.env, createSpawnRunner()));
