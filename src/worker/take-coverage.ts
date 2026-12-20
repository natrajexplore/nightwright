/**
 * Loaded with `--import` into every process of a coverage run (coverage.ts),
 * as the fork's CI loads its own copy: a server the tests stop with SIGKILL
 * never writes its coverage at exit, so it writes it four times a second.
 */
import { takeCoverage } from 'node:v8';

export const TAKE_EVERY_MS = 250;

if (process.env['NODE_V8_COVERAGE']) {
  setInterval(() => {
    takeCoverage();
  }, TAKE_EVERY_MS).unref();
}
