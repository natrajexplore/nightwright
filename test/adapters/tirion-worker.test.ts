import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { BLOCKED_FILE, STREAM_LIMIT_CHARS, createTirionWorker, workerRunDir } from '../../src/adapters/tirion-worker.ts';
import { REPO_ROOT } from '../../src/config/config.ts';
import { createRedactor } from '../../src/evidence/redact.ts';
import type { RepairRequest, WorkerRequest } from '../../src/ports/ticket.ts';
import type { TirionPort, TirionRequest, TirionResult } from '../../src/ports/tirion.ts';

const SECRET = 'nw-real-looking-secret-value';
let base: string;
let request: WorkerRequest;
let runs: TirionRequest[];

function fakeTirion(result: Partial<TirionResult>): TirionPort {
  return {
    run: (tirionRequest) => {
      runs.push(tirionRequest);
      return Promise.resolve({
        outcome: 'DONE',
        exitCode: 0,
        stdout: `{"event":"done","echo":"${SECRET}"}\n`,
        stderr: '',
        resultFile: join(tirionRequest.runDir, 'result.json'),
        durationMs: 12,
        ...result,
      });
    },
  };
}

function worker(result: Partial<TirionResult> = {}) {
  return createTirionWorker({
    tirion: fakeTirion(result),
    promptsDir: join(REPO_ROOT, 'prompts'),
    nightDir: join(base, 'runs', 'night-1'),
    redactor: createRedactor([SECRET]),
    boundary: () => 'NW-DATA-fixed',
  });
}

beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), 'nw-worker-'));
  runs = [];
  const recordingPath = join(base, 'upstream_hang.json');
  await writeFile(recordingPath, '{"probe":"upstream_hang"}');
  request = {
    ticket: { id: 'slack-upstream_hang', server: 'slack', failure: 'every call hangs forever', probe: 'upstream_hang' },
    worktree: join(base, 'worktree'),
    symptom: { probe: 'upstream_hang', summary: 'no answer within 30 s', recordingPath },
    allowedPaths: ['src/slack/test/'],
  };
});

afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

describe('createTirionWorker', () => {
  it('runs the Prover once in the worktree with the prover prompt, and keeps the evidence', async () => {
    const run = await worker().prove(request);
    expect(run).toEqual({ outcome: 'DONE', exitCode: 0 });
    const runDir = workerRunDir(join(base, 'runs', 'night-1'), 'slack-upstream_hang', 'prove');
    expect(runs).toHaveLength(1);
    expect(runs[0]?.worktree).toBe(request.worktree);
    expect(runs[0]?.runDir).toBe(runDir);
    expect(runs[0]?.prompt).toContain('# You are the Prover');
    expect(runs[0]?.prompt).toContain('<<<NW-DATA-fixed BEGIN recording>>>\n{"probe":"upstream_hang"}');
    expect(await readFile(join(runDir, 'prompt.md'), 'utf8')).toBe(runs[0]?.prompt);
    const stream = await readFile(join(runDir, 'tirion.jsonl'), 'utf8');
    expect(stream).not.toContain(SECRET);
    expect(stream).toContain('[REDACTED]');
    expect(JSON.parse(await readFile(join(runDir, 'outcome.json'), 'utf8'))).toMatchObject({ outcome: 'DONE', exitCode: 0, durationMs: 12 });
  });

  it('keeps the head of a very long Tirion stream, with its length and SHA-256', async () => {
    const long = 'e'.repeat(STREAM_LIMIT_CHARS + 5);
    await worker({ stdout: long, stderr: long }).prove(request);
    const runDir = workerRunDir(join(base, 'runs', 'night-1'), 'slack-upstream_hang', 'prove');
    for (const file of ['tirion.jsonl', 'tirion.stderr.txt']) {
      const kept = await readFile(join(runDir, file), 'utf8');
      expect(kept).toContain(`kept ${String(STREAM_LIMIT_CHARS)} of ${String(long.length)} characters; sha256 `);
      expect(kept.length).toBeLessThan(STREAM_LIMIT_CHARS + 200);
    }
  });

  it('runs the Surgeon in a folder per attempt with the surgeon prompt', async () => {
    const repair: RepairRequest = {
      ...request,
      allowedPaths: ['src/slack/'],
      attempt: 2,
      proofFiles: ['src/slack/test/hang.test.mjs'],
      probesBefore: { upstream_hang: { status: 'FAIL', summary: 'no answer' } },
    };
    await worker().repair(repair);
    expect(runs[0]?.runDir).toBe(workerRunDir(join(base, 'runs', 'night-1'), 'slack-upstream_hang', 'repair-2'));
    expect(runs[0]?.prompt).toContain('# You are the Surgeon');
    await worker().repair({ ...repair, coverageRound: true, continuesFrom: 'c3', feedback: 'coverage short' });
    expect(runs[1]?.runDir).toBe(workerRunDir(join(base, 'runs', 'night-1'), 'slack-upstream_hang', 'repair-2-coverage'));
  });

  it('gives the Surgeon the recording of what still failed on its last attempt', async () => {
    const lastAttempt = join(base, 'probes-after-1-upstream_hang.json');
    await writeFile(lastAttempt, '{"probe":"upstream_hang","steps":[]}');
    const repair: RepairRequest = {
      ...request,
      allowedPaths: ['src/slack/'],
      attempt: 2,
      proofFiles: ['src/slack/test/hang.test.mjs'],
      probesBefore: { upstream_hang: { status: 'FAIL', summary: 'no answer' } },
      feedback: 'Code checked repair attempt 1 and turned it down: probe upstream_hang still fails.',
      feedbackRecordingPath: lastAttempt,
    };
    await worker().repair(repair);
    expect(runs[0]?.prompt).not.toContain(lastAttempt);
    expect(runs[0]?.prompt).toContain('BEGIN last attempt recording>>>\n{"probe":"upstream_hang","steps":[]}');
  });

  it('passes on a usage limit with its reset time, and a lost connection, as they are', async () => {
    expect(await worker({ outcome: 'QUOTA_PAUSED', exitCode: 1, resetAt: '2026-12-18T10:30:00.000Z' }).prove(request)).toEqual({
      outcome: 'QUOTA_PAUSED',
      exitCode: 1,
      resetAt: '2026-12-18T10:30:00.000Z',
    });
    expect(await worker({ outcome: 'CONNECTION_LOST', exitCode: 75 }).prove(request)).toEqual({ outcome: 'CONNECTION_LOST', exitCode: 75 });
  });

  it("passes on Tirion's typed exit_classification and incomplete.reason, and keeps them in outcome.json", async () => {
    const typed = { exitClassification: 'incomplete', incompleteReason: 'recovery_exhausted' };
    expect(await worker({ outcome: 'FAILED', exitCode: 1, ...typed }).prove(request)).toEqual({ outcome: 'FAILED', exitCode: 1, ...typed });
    const runDir = workerRunDir(join(base, 'runs', 'night-1'), 'slack-upstream_hang', 'prove');
    expect(JSON.parse(await readFile(join(runDir, 'outcome.json'), 'utf8'))).toMatchObject(typed);
  });

  it("keeps the run's blocked host programs, redacted, one JSON line each, and an empty file when there were none", async () => {
    const attempt = { at: '2026-12-20T09:00:00.000Z', via: 'path-stub' as const, program: 'xdg-open', args: [`https://x.invalid/?t=${SECRET}`] };
    await worker({ blocked: [attempt] }).prove(request);
    const runDir = workerRunDir(join(base, 'runs', 'night-1'), 'slack-upstream_hang', 'prove');
    const kept = await readFile(join(runDir, BLOCKED_FILE), 'utf8');
    expect(kept).not.toContain(SECRET);
    expect(JSON.parse(kept)).toMatchObject({ via: 'path-stub', program: 'xdg-open' });
    expect(kept.endsWith('\n')).toBe(true);
    await worker({ blocked: [] }).prove(request);
    expect(await readFile(join(runDir, BLOCKED_FILE), 'utf8')).toBe('');
  });
});
