/**
 * Run under the preload, with `--expose-gc`, by test/upstream/preload.test.ts
 * while the fake upstream hangs. A server that gives up on a hung upstream
 * with `AbortSignal.timeout` must give up under the preload too, even when
 * garbage collection runs while the call waits. Prints one JSON line.
 */
const gc = (globalThis as { gc?: () => void }).gc;
if (gc === undefined) throw new Error('run with --expose-gc');

const started = Date.now();
const call = fetch('https://api.fixture.test/hang', { signal: AbortSignal.timeout(1000) }).then(
  () => 'answered',
  (error: unknown) => (error instanceof Error ? error.name : String(error)),
);
setTimeout(gc, 200);
const limit = setTimeout(() => {
  process.stdout.write(`${JSON.stringify({ ended: 'still waiting after 5 s' })}\n`);
  process.exit(0);
}, 5000);
const ended = await call;
clearTimeout(limit);
process.stdout.write(`${JSON.stringify({ ended, ms: Date.now() - started })}\n`);
process.exit(0);
