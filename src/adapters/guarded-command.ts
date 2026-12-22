/**
 * A command port whose every program runs under nw-guard (SPEC section 6), so
 * no program outlives the orchestrator: the guard starts it in a process group
 * of its own and kills that whole group when the orchestrator is gone, when
 * its deadline passes, or when it is told to stop. A stop (the request's
 * signal) reaches the guard as SIGTERM from the command port, and the guard
 * passes it on to the group, then kills the group a second later.
 *
 * The request's timeout becomes the guard's deadline. The port itself waits
 * {@link GUARD_MARGIN_MS} longer, so the guard ends the group before the port
 * kills the guard: a guard killed first would leave its group running.
 */
import { fileURLToPath } from 'node:url';
import { DEADLINE_FLAG } from '../guard/guard.ts';
import type { CommandPort, CommandRequest } from '../ports/command.ts';

export const NW_GUARD = fileURLToPath(new URL('../bin/nw-guard.ts', import.meta.url));
/** How much longer than the guard's deadline the port waits before it kills the guard. */
export const GUARD_MARGIN_MS = 5_000;

export interface GuardedOptions {
  /** The guard program, run with this Node. Default: nw-guard. */
  guard?: string;
  /** Stops every program the port runs, as the request's own signal does. */
  signal?: AbortSignal;
}

function eitherSignal(a: AbortSignal | undefined, b: AbortSignal | undefined): AbortSignal | undefined {
  if (a === undefined) return b;
  return b === undefined ? a : AbortSignal.any([a, b]);
}

/** `request`, run as `node nw-guard --deadline-ms <its timeout> <its command> <its args>`. */
export function guardedRequest(request: CommandRequest, options: GuardedOptions = {}): CommandRequest {
  const signal = eitherSignal(request.signal, options.signal);
  return {
    ...request,
    command: process.execPath,
    args: [options.guard ?? NW_GUARD, DEADLINE_FLAG, String(request.timeoutMs), request.command, ...request.args],
    timeoutMs: request.timeoutMs + GUARD_MARGIN_MS,
    ...(signal === undefined ? {} : { signal }),
  };
}

export function guardedCommands(port: CommandPort, options: GuardedOptions = {}): CommandPort {
  return { run: (request) => port.run(guardedRequest(request, options)) };
}
