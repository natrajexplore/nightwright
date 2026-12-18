// Fixture: like the healthy server, but its upstream errors include its token.
// It must fail secret_echo and nothing else.
import { runFixtureServer, timeoutFromEnv } from './fixture-server.ts';

await runFixtureServer({ timeoutMs: timeoutFromEnv(), leakToken: true });
