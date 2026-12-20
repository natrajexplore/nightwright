// Fixture for the coverage helper: a "server" the test stops with SIGKILL,
// so V8 never writes its coverage at exit; only the preload's writes count.
import process from 'node:process';
import { setInterval } from 'node:timers';
import { double } from './lib.mjs';

process.stdout.write(`ready ${String(double(21))}\n`);
setInterval(() => undefined, 1000);
