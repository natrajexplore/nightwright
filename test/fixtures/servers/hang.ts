// Fixture: like the healthy server, but it never gives up on a hung upstream.
// It must fail upstream_hang and nothing else.
import { runFixtureServer } from './fixture-server.ts';

await runFixtureServer({ timeoutMs: undefined, leakToken: false });
