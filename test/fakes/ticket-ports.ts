/**
 * In-memory fakes of every port a ticket's workflow uses. The fake git keeps
 * real snapshots, so resets, commits and diffs behave; the fake worker edits
 * files; the fake checks read those files. A script decides what the worker
 * does and what the gate and the Skeptic say on each attempt.
 */
import { createHash } from 'node:crypto';
import type {
  ChecksPort,
  ClockPort,
  CodingWorkerPort,
  FaultLogPort,
  ForgePort,
  InfraFaultNote,
  GatePort,
  GitPort,
  RepairRequest,
  SkepticPort,
  SkepticRequest,
  TicketLedgerPort,
  TicketPorts,
  TicketSpec,
  WorkerRun,
  Worktree,
} from '../../src/ports/ticket.ts';
import { outcomeForExit } from '../../src/tirion/outcome.ts';
import { branchFor } from '../../src/ticket/branch.ts';
import { upsertSection } from '../../src/ticket/evidence.ts';
import { InfrastructureError } from '../../src/ports/fault.ts';
import { emptyLedger, findTicket, moveTicket, addTicket, type Ledger } from '../../src/ticket/ledger.ts';
import type { TicketStatus } from '../../src/ticket/status.ts';

export const SERVER_FILE = 'src/slack/index.ts';
export const PROOF_FILE = 'src/slack/test/hang.test.mjs';
/** The test file the Surgeon adds in a coverage round. */
export const OWN_TEST_FILE = 'src/slack/test/own.test.mjs';

/** The fake's files on `server`; on slack they are the three above. */
export function serverFiles(server: string): { server: string; proof: string; ownTest: string } {
  return { server: `src/${server}/index.ts`, proof: `src/${server}/test/hang.test.mjs`, ownTest: `src/${server}/test/own.test.mjs` };
}
export const FAKE_NOW = new Date('2026-12-18T09:00:00.000Z');
/** What the agent saw on the hang probe, on the broken server and on the repaired one. */
export const FAKE_SAW_BEFORE = { tool: 'slack_list_channels', isError: false, text: '(no answer at all)' };
export const FAKE_SAW_AFTER = { tool: 'slack_list_channels', isError: true, text: 'Slack did not answer in time. Safe to retry.' };

function exitRun(exitCode: number): WorkerRun {
  return { outcome: outcomeForExit(exitCode), exitCode };
}

export interface FakeScript {
  /** Files the Prover writes. Default: one test file. */
  proofFiles?: string[];
  proverExit?: number;
  /** The proof test passes even on the original server. */
  proofPassesOnOriginal?: boolean;
  /** The symptom's probe passes on the original server. */
  symptomPassesOnOriginal?: boolean;
  /** Exit code of each repair attempt. Default 0. */
  surgeonExits?: number[];
  /** Whether each repair attempt fixes the server. Default true. */
  fixes?: boolean[];
  surgeonEditsProof?: boolean;
  /** The repair breaks the `handshake` probe, which passed before. */
  breaksHandshake?: boolean;
  buildFails?: boolean;
  /** The gate on each attempt. Default green. */
  gates?: boolean[];
  /** The Skeptic's verdict on each attempt. Default ACCEPT. */
  verdicts?: ('ACCEPT' | 'REJECT')[];
  /** Methods that throw on their first call only, such as `forge.ensurePullRequest`. */
  failOnce?: string[];
  /** Runs the Prover returns, in turn, before its scripted one: usage limits, lost connections. */
  proveFaults?: WorkerRun[];
  /** The Prover writes its files, then Tirion ends it exit 1 with this `exit_classification` and `incomplete.reason`. */
  proverIncomplete?: { exitClassification: string; incompleteReason: string };
  /** Runs the Surgeon returns, in turn, before its scripted one. */
  repairFaults?: WorkerRun[];
  /** The regression test breaks the server's build. */
  proofBreaksBuild?: boolean;
  /** Whether each coverage run, in turn, finds the repair's new line covered, or fails. Default covered. */
  coverage?: (boolean | 'error')[];
  /** Exit code of every coverage round. Default 0. */
  roundExit?: number;
  /** Calls that fail with an infrastructure fault, `times` times in a row, such as `forge.publishEvidence`. */
  infraFaults?: { call: string; times: number; message: string; service?: string; retryable?: boolean }[];
}

type Files = Record<string, string>;

export interface FakeWorldState {
  calls: string[];
  repairRequests: RepairRequest[];
  skepticRequests: SkepticRequest[];
  files: Files;
  head: string;
  commits: Record<string, Files>;
  accepted: Record<string, string>;
  remote: Record<string, string>;
  pullRequests: Record<string, number>;
  bodies?: Record<string, string>;
  failed: string[];
  startCommits: Record<string, string>;
}

export class FakeWorld implements TicketPorts {
  readonly calls: string[] = [];
  readonly repairRequests: RepairRequest[] = [];
  readonly skepticRequests: SkepticRequest[] = [];
  /** Every wait the steps asked for, in milliseconds. */
  readonly sleeps: number[] = [];
  /** The label of each coverage run. */
  readonly coverageLabels: string[] = [];
  /** Every ledger move, with its note. */
  readonly moves: { to: TicketStatus; resetAt?: string; reason?: string }[] = [];
  ledgerState: Ledger;
  files: Files = { [SERVER_FILE]: 'broken' };
  readonly commits = new Map<string, Files>();
  readonly accepted = new Map<string, string>();
  readonly remote = new Map<string, string>();
  readonly pullRequests = new Map<string, number>();
  /** Each pull request's body, by number. */
  readonly bodies = new Map<string, string>();
  private readonly failed = new Set<string>();
  /** Every infrastructure fault the steps recorded. */
  readonly faultNotes: InfraFaultNote[] = [];
  private readonly infraFailures = new Map<string, number>();
  private readonly startCommits = new Map<string, string>();

  private readonly script: FakeScript;
  /** The server of the ticket being worked, whose files the steps change. */
  private server: string;

  constructor(ticket: TicketSpec, script: FakeScript = {}) {
    this.script = script;
    this.server = ticket.server;
    this.ledgerState = addTicket(emptyLedger(), ticket, 'T0');
    this.commits.set('c0', { ...this.files });
    this.head = 'c0';
  }

  head: string;

  status(id: string): TicketStatus | undefined {
    return findTicket(this.ledgerState, id)?.status;
  }

  count(call: string): number {
    return this.calls.filter((name) => name === call).length;
  }

  private record(call: string): void {
    this.calls.push(call);
    if (this.script.failOnce?.includes(call) === true && !this.failed.has(call)) {
      this.failed.add(call);
      throw new Error(`${call} failed once`);
    }
    const fault = this.script.infraFaults?.find((entry) => entry.call === call);
    const seen = this.infraFailures.get(call) ?? 0;
    if (fault !== undefined && seen < fault.times) {
      this.infraFailures.set(call, seen + 1);
      throw new InfrastructureError(fault.service ?? 'GitHub', fault.message, fault.retryable === undefined ? {} : { retryable: fault.retryable });
    }
  }

  faults: FaultLogPort = {
    record: async (_ticketId, note) => {
      this.faultNotes.push(note);
      await Promise.resolve();
    },
  };

  /** The attempt of the latest repair request. A repeated attempt (after a crash) keeps its number. */
  private attempt(): number {
    return this.repairRequests.at(-1)?.attempt ?? 0;
  }

  /** Everything the world remembers, as JSON, so a fixture can keep it on disk across a crash. */
  snapshot(): FakeWorldState {
    return {
      calls: [...this.calls],
      repairRequests: [...this.repairRequests],
      skepticRequests: [...this.skepticRequests],
      files: { ...this.files },
      head: this.head,
      commits: Object.fromEntries(this.commits),
      accepted: Object.fromEntries(this.accepted),
      remote: Object.fromEntries(this.remote),
      pullRequests: Object.fromEntries(this.pullRequests),
      bodies: Object.fromEntries(this.bodies),
      failed: [...this.failed],
      startCommits: Object.fromEntries(this.startCommits),
    };
  }

  restore(state: FakeWorldState): void {
    this.calls.splice(0, this.calls.length, ...state.calls);
    this.repairRequests.splice(0, this.repairRequests.length, ...state.repairRequests);
    this.skepticRequests.splice(0, this.skepticRequests.length, ...state.skepticRequests);
    this.files = { ...state.files };
    this.head = state.head;
    const fill = <V>(map: Map<string, V>, entries: Record<string, V>) => {
      map.clear();
      for (const [key, value] of Object.entries(entries)) map.set(key, value);
    };
    fill(this.commits, state.commits);
    fill(this.accepted, state.accepted);
    fill(this.remote, state.remote);
    fill(this.pullRequests, state.pullRequests);
    fill(this.bodies, state.bodies ?? {});
    fill(this.startCommits, state.startCommits);
    this.failed.clear();
    for (const call of state.failed) this.failed.add(call);
  }

  private pick<T>(list: readonly T[] | undefined, fallback: T): T {
    return list?.[this.attempt() - 1] ?? fallback;
  }

  ledger: TicketLedgerPort = {
    move: async (ticketId, to, note) => {
      this.record('ledger.move');
      this.ledgerState = moveTicket(this.ledgerState, ticketId, to, 'T1', note);
      this.moves.push({ to, ...note });
      await Promise.resolve();
    },
  };

  clock: ClockPort = {
    now: () => FAKE_NOW,
    sleep: async (ms) => {
      this.sleeps.push(ms);
      await Promise.resolve();
    },
  };

  git: GitPort = {
    prepareWorktree: async (ticket): Promise<Worktree> => {
      this.record('git.prepareWorktree');
      this.server = ticket.server;
      const start = this.startCommits.get(ticket.id) ?? this.accepted.get(ticket.server) ?? 'c0';
      this.startCommits.set(ticket.id, start);
      this.checkout(start);
      return Promise.resolve({ path: `/worktrees/${ticket.id}`, startCommit: start });
    },
    resetTo: async (_worktree, commit) => {
      this.record('git.resetTo');
      this.checkout(commit);
      await Promise.resolve();
    },
    commitAll: async () => {
      this.record('git.commitAll');
      const current = this.commits.get(this.head);
      if (JSON.stringify(current) === JSON.stringify(this.files)) return this.head;
      const sha = `c${String(this.commits.size)}`;
      this.commits.set(sha, { ...this.files });
      this.head = sha;
      return Promise.resolve(sha);
    },
    changedFiles: async (_worktree, from, to) => {
      this.record('git.changedFiles');
      const a = this.commits.get(from) ?? {};
      const b = this.commits.get(to) ?? {};
      const names = new Set([...Object.keys(a), ...Object.keys(b)]);
      return Promise.resolve([...names].filter((name) => a[name] !== b[name]).sort((x, y) => x.localeCompare(y)));
    },
    diff: async (_worktree, from, to) => {
      this.record('git.diff');
      return Promise.resolve(`diff ${from}..${to}`);
    },
    addedLines: async (_worktree, from, to) => {
      this.record('git.addedLines');
      const a = this.commits.get(from) ?? {};
      const b = this.commits.get(to) ?? {};
      const changed = Object.entries(b).filter(([name, text]) => a[name] !== text);
      return Promise.resolve(Object.fromEntries(changed.map(([name, text]) => [name, [{ line: 1, text }]])));
    },
    markAccepted: async (server, commit) => {
      this.record('git.markAccepted');
      this.accepted.set(server, commit);
      await Promise.resolve();
    },
    restoreBranch: async (server) => {
      this.record('git.restoreBranch');
      const commit = this.accepted.get(server) ?? 'c0';
      this.checkout(commit);
      return Promise.resolve(commit);
    },
  };

  forge: ForgePort = {
    branch: (server) => branchFor(server),
    push: async (server, commit) => {
      this.record('forge.push');
      this.remote.set(server, commit);
      await Promise.resolve();
    },
    ensurePullRequest: async (server) => {
      this.record('forge.ensurePullRequest');
      const number = this.pullRequests.get(server) ?? this.pullRequests.size + 1;
      this.pullRequests.set(server, number);
      return Promise.resolve(number);
    },
    publishEvidence: async (pr, ticketId, evidence) => {
      this.record('forge.publishEvidence');
      this.bodies.set(String(pr), upsertSection(this.bodies.get(String(pr)) ?? '', ticketId, evidence));
      await Promise.resolve();
    },
  };

  gate: GatePort = {
    waitForGate: async (pr, commit) => {
      this.record('gate.waitForGate');
      const green = this.pick(this.script.gates, true);
      const url = `https://sonarcloud.io/summary/new_code?id=fake&pullRequest=${String(pr)}`;
      return Promise.resolve({ green, issues: green ? [] : [`S3776 complexity, attempt ${String(this.attempt())}`], analysedRevision: commit, url });
    },
  };

  worker: CodingWorkerPort = {
    prove: async (request) => {
      this.record('worker.prove');
      this.server = request.ticket.server;
      const fault = this.script.proveFaults?.shift();
      if (fault !== undefined) return fault;
      for (const file of this.script.proofFiles ?? [this.paths().proof]) this.files[file] = 'expect(call).toFinishWithin(30_000)';
      const incomplete = this.script.proverIncomplete;
      if (incomplete !== undefined) return Promise.resolve({ ...exitRun(1), ...incomplete });
      return Promise.resolve(exitRun(this.script.proverExit ?? 0));
    },
    repair: async (request) => {
      this.record('worker.repair');
      this.repairRequests.push(request);
      const fault = this.script.repairFaults?.shift();
      if (fault !== undefined) return fault;
      if (request.coverageRound === true) {
        this.files[this.paths().ownTest] = `covers attempt ${String(request.attempt)}`;
        return Promise.resolve(exitRun(this.script.roundExit ?? 0));
      }
      const exitCode = this.pick(this.script.surgeonExits, 0);
      this.files[this.paths().server] = this.pick(this.script.fixes, true) ? `fixed ${String(request.attempt)}` : 'still broken';
      if (this.script.surgeonEditsProof === true) this.files[this.paths().proof] = 'expect(true).toBe(true)';
      return Promise.resolve(exitRun(exitCode));
    },
  };

  checks: ChecksPort = {
    runTests: async () => {
      this.record('checks.runTests');
      return Promise.resolve(this.script.proofPassesOnOriginal === true || this.fixed());
    },
    build: async () => {
      this.record('checks.build');
      return Promise.resolve(this.script.proofBreaksBuild !== true);
    },
    runProbes: async () => {
      this.record('checks.runProbes');
      const symptom = this.fixed() || this.script.symptomPassesOnOriginal === true;
      const handshake = !(this.fixed() && this.script.breaksHandshake === true);
      const verdict = (pass: boolean) => ({ status: pass ? ('PASS' as const) : ('FAIL' as const), summary: pass ? 'fine' : 'broken' });
      // What the agent saw on the hang probe's first call: nothing at all, or a clear error.
      const saw = symptom ? FAKE_SAW_AFTER : FAKE_SAW_BEFORE;
      return Promise.resolve({ handshake: verdict(handshake), bad_args: verdict(true), upstream_hang: { ...verdict(symptom), saw } });
    },
    recordingPath: (ticket, label, probe) => `/runs/${ticket.id}/probes-${label}/${probe}.json`,
    buildAndTest: async () => {
      this.record('checks.buildAndTest');
      return Promise.resolve(this.script.buildFails === true ? { ok: false as const, output: 'the build exited 2:\nTS2322' } : { ok: true as const });
    },
    coverage: async (_worktree, _ticket, label) => {
      this.record('checks.coverage');
      this.coverageLabels.push(label);
      const covered = this.script.coverage?.shift() ?? true;
      if (covered === 'error') return Promise.resolve({ ok: false as const, error: 'the tests with coverage exited 1' });
      return Promise.resolve({ ok: true as const, report: { [this.paths().server]: { lines: { '1': covered ? 1 : 0 }, branches: [] } } });
    },
    sha256: async (_worktree, file) => {
      this.record('checks.sha256');
      return Promise.resolve(createHash('sha256').update(this.files[file] ?? '').digest('hex'));
    },
  };

  skeptic: SkepticPort = {
    review: async (request) => {
      this.record('skeptic.review');
      this.skepticRequests.push(request);
      const verdict = this.pick(this.script.verdicts, 'ACCEPT');
      return Promise.resolve({ verdict, reason: verdict === 'ACCEPT' ? 'timeout is bounded and tested' : 'the timeout is 10 minutes' });
    },
  };

  private paths(): ReturnType<typeof serverFiles> {
    return serverFiles(this.server);
  }

  private fixed(): boolean {
    return this.files[this.paths().server]?.startsWith('fixed') === true;
  }

  private checkout(commit: string): void {
    this.files = { ...(this.commits.get(commit) ?? {}) };
    this.head = commit;
  }
}
