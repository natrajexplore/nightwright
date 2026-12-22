/**
 * The real world of a shift: the Examiner on the target checkout, Triage and
 * the Newcomer on the models in configuration, the night's real ports, and
 * the night's evidence folder. Every model runs through the `claude` CLI with
 * PATH and HOME only, so it sees no token.
 */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createLocalCommandPort } from '../adapters/command-local.ts';
import { probesDir } from '../adapters/target-checks.ts';
import { guardedModelProviders } from '../agents/models.ts';
import { guardedNewcomer } from '../agents/newcomer.ts';
import { triage } from '../agents/triage.ts';
import { realDeps } from '../cli/examine.ts';
import { MODEL_ENV, type NightConfig } from '../config/config.ts';
import { isNotFound, writeFileAtomic } from '../evidence/atomic-write.ts';
import type { Redactor } from '../evidence/redact.ts';
import { examine, type ExamineDeps } from '../examiner/examine.ts';
import { saveExamination } from '../examiner/report.ts';
import { patientTarget } from '../examiner/targets.ts';
import { loadTaskFile } from '../newcomer/score.ts';
import type { NewcomerPort } from '../ports/agents.ts';
import type { CommandPort } from '../ports/command.ts';
import type { ClockPort, TicketSpec } from '../ports/ticket.ts';
import { afterLabel } from '../ticket/steps.ts';
import { modelCwd, realPorts, toolEnv } from './real-ports.ts';
import type { ShiftWorld } from './shift.ts';

export interface RealWorldOptions {
  config: NightConfig;
  /** `runs/<night>/`. */
  nightDir: string;
  redactor: Redactor;
  hostEnv: Readonly<Record<string, string | undefined>>;
  clock: ClockPort;
  /** Ends every program, server and worker in flight when it fires. */
  signal?: AbortSignal;
  /** Overrides, as tests do. */
  command?: CommandPort;
  examineDeps?: () => ExamineDeps;
}

function model(config: NightConfig, field: keyof typeof MODEL_ENV): string {
  const value = config[field];
  if (value === undefined) throw new Error(`set ${MODEL_ENV[field]}; the preflight should have refused to start`);
  return value;
}

/** The tool list a saved handshake recording holds, if the server connected. */
export async function recordedTools(path: string): Promise<unknown[] | undefined> {
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch (error) {
    if (isNotFound(error)) return undefined;
    throw error;
  }
  const recording = JSON.parse(text) as { connect?: { ok?: unknown }; tools?: unknown };
  return recording.connect?.ok === true && Array.isArray(recording.tools) ? recording.tools : undefined;
}

export function realWorld(options: RealWorldOptions): ShiftWorld {
  const { config, nightDir, redactor, hostEnv } = options;
  const { signal } = options;
  const command = options.command ?? createLocalCommandPort(signal);
  // Triage's calls run under nw-guard, as the Skeptic's and the Newcomer's do.
  const providers = (id: string) => guardedModelProviders([id], { command, env: toolEnv(hostEnv), cwd: modelCwd() });
  const newcomer: NewcomerPort = {
    choose: (request) => {
      const id = model(config, 'newcomerModel');
      return guardedNewcomer({ model: id, command, env: toolEnv(hostEnv), cwd: modelCwd() }).choose(request);
    },
  };
  return {
    examine: async (server) => {
      const target = patientTarget(server, config.targetDir);
      if (target === undefined) throw new Error(`no examination target for server ${server}`);
      const exam = await examine(target, (options.examineDeps ?? (() => realDeps(signal)))());
      await saveExamination(join(nightDir, 'examine', server), exam);
      return exam;
    },
    triage: (symptoms) => {
      const id = model(config, 'triageModel');
      return triage(symptoms, { model: id, providers: providers(id) });
    },
    newcomer,
    newcomerTasks: (server) => loadTaskFile(server),
    ports: (ledger) => realPorts({ config, nightDir, redactor, hostEnv, clock: options.clock, command, ...(signal === undefined ? {} : { signal }) }, ledger),
    toolsAfter: (ticket: TicketSpec, attempt: number) => recordedTools(join(probesDir(nightDir, ticket.id, afterLabel(attempt)), 'handshake.json')),
    saveEvidence: (name, value) => writeFileAtomic(join(nightDir, name), `${redactor.text(JSON.stringify(value, null, 2))}\n`),
  };
}
