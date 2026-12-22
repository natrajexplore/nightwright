/**
 * The coding worker on the Tirion port (SPEC section 7): the Prover and the
 * Surgeon are each one headless Tirion run in the ticket's worktree, with a
 * prompt from `prompts/`. The prompt, Tirion's event stream and its stderr
 * are kept, redacted, in `runs/<night>/<ticket>/<role>/` as evidence.
 */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { writeFileAtomic } from '../evidence/atomic-write.ts';
import { capText } from '../evidence/cap.ts';
import type { Redactor } from '../evidence/redact.ts';
import type { CodingWorkerPort, RepairRequest, WorkerRequest, WorkerRun } from '../ports/ticket.ts';
import type { TirionPort, TirionResult } from '../ports/tirion.ts';
import { newBoundary, proverPrompt, surgeonPrompt, type PromptInput } from '../worker/prompt.ts';

export const PROVER_TEMPLATE = 'prover.md';
export const SURGEON_TEMPLATE = 'surgeon.md';
/** The longest Tirion stream kept per run, in characters; a longer one keeps its head, length and SHA-256. */
export const STREAM_LIMIT_CHARS = 1_048_576;
/** In the run folder: every host program the run tried to start, one JSON line each. Empty when there were none. */
export const BLOCKED_FILE = 'blocked-programs.jsonl';

export interface TirionWorkerOptions {
  tirion: TirionPort;
  /** The folder holding `prover.md` and `surgeon.md`. */
  promptsDir: string;
  /** `runs/<night>/`. */
  nightDir: string;
  redactor: Redactor;
  boundary?: () => string;
}

function toRun(result: TirionResult): WorkerRun {
  return {
    outcome: result.outcome,
    exitCode: result.exitCode,
    ...(result.resetAt === undefined ? {} : { resetAt: result.resetAt }),
    ...(result.exitClassification === undefined ? {} : { exitClassification: result.exitClassification }),
    ...(result.incompleteReason === undefined ? {} : { incompleteReason: result.incompleteReason }),
  };
}

export function workerRunDir(nightDir: string, ticketId: string, role: string): string {
  return join(nightDir, ticketId, role);
}

export function createTirionWorker(options: TirionWorkerOptions): CodingWorkerPort {
  const boundary = options.boundary ?? newBoundary;
  const { redactor } = options;

  const input = async (request: WorkerRequest): Promise<PromptInput> => ({
    recording: await readFile(request.symptom.recordingPath, 'utf8'),
    boundary: boundary(),
  });

  const repairInput = async (request: RepairRequest): Promise<PromptInput> => {
    const path = request.feedbackRecordingPath;
    if (path === undefined) return input(request);
    return { ...(await input(request)), feedbackRecording: await readFile(path, 'utf8') };
  };

  const run = async (request: WorkerRequest, role: string, prompt: string): Promise<WorkerRun> => {
    const runDir = workerRunDir(options.nightDir, request.ticket.id, role);
    await writeFileAtomic(join(runDir, 'prompt.md'), redactor.text(prompt));
    const result = await options.tirion.run({ prompt, worktree: request.worktree, runDir });
    await writeFileAtomic(join(runDir, 'tirion.jsonl'), capText(redactor.text(result.stdout), STREAM_LIMIT_CHARS).text);
    await writeFileAtomic(join(runDir, 'tirion.stderr.txt'), capText(redactor.text(result.stderr), STREAM_LIMIT_CHARS).text);
    if (result.blocked !== undefined) {
      const lines = result.blocked.map((attempt) => `${JSON.stringify(attempt)}\n`).join('');
      await writeFileAtomic(join(runDir, BLOCKED_FILE), redactor.text(lines));
    }
    const summary = { ...toRun(result), durationMs: result.durationMs, resultFile: result.resultFile };
    await writeFileAtomic(join(runDir, 'outcome.json'), `${JSON.stringify(summary, null, 2)}\n`);
    return toRun(result);
  };

  return {
    async prove(request: WorkerRequest): Promise<WorkerRun> {
      const template = await readFile(join(options.promptsDir, PROVER_TEMPLATE), 'utf8');
      return run(request, 'prove', proverPrompt(template, request, await input(request)));
    },
    async repair(request: RepairRequest): Promise<WorkerRun> {
      const template = await readFile(join(options.promptsDir, SURGEON_TEMPLATE), 'utf8');
      const role = `repair-${String(request.attempt)}${request.coverageRound === true ? '-coverage' : ''}`;
      return run(request, role, surgeonPrompt(template, request, await repairInput(request)));
    },
  };
}
