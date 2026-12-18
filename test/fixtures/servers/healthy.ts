// Fixture: a healthy server. It must pass every probe.
import { runFixtureServer, timeoutFromEnv } from './fixture-server.ts';

await runFixtureServer({ timeoutMs: timeoutFromEnv(), leakToken: false });
