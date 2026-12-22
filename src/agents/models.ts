/** The Omega provider registry for the model strings in configuration. */
import { ProviderRegistry } from '@future-agi/omega-core';
import { createClaudeCliModel } from '../adapters/claude-cli-model.ts';
import { guardedCommands, type GuardedOptions } from '../adapters/guarded-command.ts';
import type { CommandPort } from '../ports/command.ts';
import { parseModelRoute } from './model-route.ts';

export interface ModelDeps {
  command: CommandPort;
  /** The model process's whole environment: PATH and HOME, no token. */
  env: Readonly<Record<string, string>>;
  /** An empty folder for the model process to run in. */
  cwd: string;
}

/** One provider per distinct model string. A string that is not a known route throws. */
export function modelProviders(models: readonly string[], deps: ModelDeps): ProviderRegistry {
  const registry = new ProviderRegistry();
  for (const text of new Set(models)) {
    const parsed = parseModelRoute(text);
    if (!parsed.ok) throw new Error(parsed.error);
    const { id, model } = parsed.route;
    registry.register(createClaudeCliModel({ id, model, command: deps.command, env: deps.env, cwd: deps.cwd }));
  }
  return registry;
}

/**
 * As {@link modelProviders}, with every model call under nw-guard in a process
 * group of its own (SPEC section 6): a stop, its deadline or the death of the
 * orchestrator ends the call's whole group. Triage, the Skeptic and the
 * Newcomer all run this way.
 */
export function guardedModelProviders(models: readonly string[], deps: ModelDeps & GuardedOptions): ProviderRegistry {
  const guard = deps.guard === undefined ? {} : { guard: deps.guard };
  const signal = deps.signal === undefined ? {} : { signal: deps.signal };
  return modelProviders(models, { command: guardedCommands(deps.command, { ...guard, ...signal }), env: deps.env, cwd: deps.cwd });
}
