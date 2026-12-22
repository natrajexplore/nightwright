/**
 * Ports for one ticket's workflow (SPEC section 5). Every side effect of a
 * step goes through one of these, so tests run the whole workflow on
 * in-memory fakes. Each method that changes something must be safe to call
 * twice, because the step in flight at a crash runs again (SPEC section 6).
 */
import type { AgentSaw } from '../examiner/saw.ts';
import type { VerdictStatus } from '../examiner/types.ts';
import type { AddedLines, CoverageReport } from '../ticket/new-coverage.ts';
import type { TicketStatus } from '../ticket/status.ts';
import type { TirionOutcome } from './tirion.ts';

/** One ticket: one server plus one kind of failure, found by one probe. */
export interface TicketSpec {
  id: string;
  server: string;
  /** The kind of failure, such as "every call hangs forever". */
  failure: string;
  /** The probe that found the symptom, such as `upstream_hang`. */
  probe: string;
  /** Set when Triage refused the ticket; the reason it gave. */
  refusal?: string;
}

/** Why a ticket moved, for the ledger and the log. */
export interface StatusNote {
  reason?: string;
  /** For `QUOTA_PAUSED`: when the usage limit resets, ISO 8601 UTC, if the provider said. */
  resetAt?: string;
}

/** The ticket ledger. Moving a ticket to the status it already has is a no-op. */
export interface TicketLedgerPort {
  move(ticketId: string, to: TicketStatus, note?: StatusNote): Promise<void>;
}

/** Time, so waits for a usage limit or a retry are instant in tests. */
export interface ClockPort {
  now(): Date;
  sleep(ms: number): Promise<void>;
}

export interface Worktree {
  path: string;
  /** The commit the ticket started from, recorded the first time. */
  startCommit: string;
}

/** Local git, in the ticket's worktree on branch `<prefix>/<server>`. */
export interface GitPort {
  /** Deletes and recreates the ticket's worktree from its recorded start commit. */
  prepareWorktree(ticket: TicketSpec): Promise<Worktree>;
  /** Discards every change and moves the worktree to `commit`. */
  resetTo(worktree: string, commit: string): Promise<void>;
  /** Commits every change and returns the new commit; with nothing to commit, returns HEAD. */
  commitAll(worktree: string, message: string): Promise<string>;
  /** The files that differ between two commits. */
  changedFiles(worktree: string, from: string, to: string): Promise<string[]>;
  diff(worktree: string, from: string, to: string): Promise<string>;
  /** The lines added or changed between two commits, by file, as SonarQube counts new code. */
  addedLines(worktree: string, from: string, to: string): Promise<AddedLines>;
  /** Records `commit` as the branch's last accepted commit. */
  markAccepted(server: string, commit: string): Promise<void>;
  /** Returns the local branch to its last accepted commit, and returns that commit. */
  restoreBranch(server: string): Promise<string>;
}

/** The pull request host: the fork named in `NW_TARGET_REPO`. Only the Gatekeeper's code calls it. */
export interface ForgePort {
  /** The server's branch on the fork: `<prefix>/<server>`, `nw/<server>` unless a demo prefix is set. */
  branch(server: string): string;
  /** Pushes `commit` from the server's worktree to its branch on the fork, with a lease. */
  push(server: string, commit: string): Promise<void>;
  /** The open pull request for the server's branch, created as a draft if there is none. Returns its number. */
  ensurePullRequest(server: string): Promise<number>;
  /** Replaces this ticket's section of the pull request's body with `evidence` (Markdown). */
  publishEvidence(pr: number, ticketId: string, evidence: string): Promise<void>;
}

export interface GateVerdict {
  green: boolean;
  /**
   * The gate's failed conditions, then the pull request's open issues and
   * unreviewed hotspots, one per line. When the gate is red they go back to the Surgeon.
   */
  issues: string[];
  /** The commit SonarQube analysed for the verdict: exactly the commit asked for. */
  analysedRevision?: string;
  /** When that analysis ran, as SonarQube gives it. */
  analysedAt?: string;
  /** Where a person can see the analysis. */
  url?: string;
}

/** SonarQube's quality gate on the pull request. Reads only. */
export interface GatePort {
  /** Waits for the analysis of exactly `commit` on pull request `pr`, and returns the gate. */
  waitForGate(pr: number, commit: string): Promise<GateVerdict>;
}

/** The symptom as the Examiner recorded it on the original server. */
export interface SymptomEvidence {
  probe: string;
  /** The probe's verdict summary on the original server. */
  summary: string;
  /** The saved recording of the probe, as the checks port wrote it. */
  recordingPath: string;
}

export interface WorkerRequest {
  ticket: TicketSpec;
  worktree: string;
  symptom: SymptomEvidence;
  /** Repository paths the worker may change: a file, or a folder ending in `/`. */
  allowedPaths: string[];
}

export interface RepairRequest extends WorkerRequest {
  /** 1 or 2. */
  attempt: number;
  /** The regression test files. The Surgeon may not change them. */
  proofFiles: string[];
  /** Every probe on the original server: those that passed must still pass. */
  probesBefore: ProbeVerdicts;
  /** Why the last attempt was turned down: verify_repair's problems, the gate's issues or the Skeptic's reason. */
  feedback?: string;
  /** When verify_repair turned the last attempt down: the recording of the probe that still failed. */
  feedbackRecordingPath?: string;
  /**
   * Set when the worktree does not start at the proof commit but holds an
   * earlier repair that passed every check code makes: its commit.
   */
  continuesFrom?: string;
  /**
   * A coverage round: the repair passed every check but new-code coverage, and
   * the Surgeon adds tests to it within the same attempt.
   */
  coverageRound?: boolean;
}

/** How one worker run ended. Code decides it from the exit code and Tirion's diagnostics. */
export interface WorkerRun {
  outcome: TirionOutcome;
  /** Null when the worker never ran. */
  exitCode: number | null;
  /** For `QUOTA_PAUSED`: when the limit resets, if the provider said. */
  resetAt?: string;
  /** Tirion's typed `exit_classification`, when its result file has one. */
  exitClassification?: string;
  /** Tirion's typed `incomplete.reason`, when its result file has one. */
  incompleteReason?: string;
}

/** The coding worker (Tirion, headless). Only how it ended is a fact. */
export interface CodingWorkerPort {
  prove(request: WorkerRequest): Promise<WorkerRun>;
  repair(request: RepairRequest): Promise<WorkerRun>;
}

export interface ProbeResult {
  status: VerdictStatus;
  summary: string;
  /** What the agent saw on the first call the probe provoked, when there was one. */
  saw?: AgentSaw;
}

/** Every probe's verdict, by probe name. */
export type ProbeVerdicts = Record<string, ProbeResult>;

/** A coverage run's lcov report, or why there is none. */
export type CoverageRun = { ok: true; report: CoverageReport } | { ok: false; error: string };

/** Whether a build or a test run passed; when it did not, what its output says about why. */
export type CheckRun = { ok: true } | { ok: false; output: string };

/** Facts about the worktree, checked by code. */
export interface ChecksPort {
  /** Whether the server builds. */
  build(worktree: string, server: string): Promise<boolean>;
  /** Whether every one of `files` runs and passes, on the server as last built. */
  runTests(worktree: string, server: string, files: readonly string[]): Promise<boolean>;
  /**
   * Builds the server and runs every probe on it, behind the fake upstream.
   * The recordings are saved as the ticket's `label` set, such as `before`.
   */
  runProbes(worktree: string, ticket: TicketSpec, label: string): Promise<ProbeVerdicts>;
  /** Where `runProbes` saved the recording of `probe` in its `label` set. */
  recordingPath(ticket: TicketSpec, label: string, probe: string): string;
  /** Whether the server builds and all its tests pass. */
  buildAndTest(worktree: string, server: string): Promise<CheckRun>;
  /**
   * Runs every test of the server with coverage, as the fork's CI does (`nw-coverage`),
   * and gives the lcov report by repository path. The report is kept as the ticket's `label` set.
   */
  coverage(worktree: string, ticket: TicketSpec, label: string): Promise<CoverageRun>;
  sha256(worktree: string, file: string): Promise<string>;
}

export type SkepticVerdict = { verdict: 'ACCEPT'; reason: string } | { verdict: 'REJECT'; reason: string };

/**
 * What the Skeptic sees: the repair, the proof and the facts code checked.
 * Never the Surgeon's own account of its work.
 */
export interface SkepticRequest {
  ticket: TicketSpec;
  /** The repair attempt, 1 or 2. */
  attempt: number;
  /** The repair: the diff from the proof commit to the repair commit. */
  diff: string;
  /** The proof: the diff from the start commit to the proof commit, the regression test. */
  proof: string;
  /** The facts code checked (probes before and after, the gate), as JSON text. */
  evidence: string;
}

/** The Skeptic: an agent with no tools that tries to refute the repair. Only its ACCEPT makes a ticket REPAIRED. */
export interface SkepticPort {
  review(request: SkepticRequest): Promise<SkepticVerdict>;
}

/** One infrastructure fault a step met, for the log. */
export interface InfraFaultNote {
  step: string;
  /** The service that failed, such as `GitHub`. */
  service: string;
  error: string;
  /** 1 for the first failure of this call. */
  attempt: number;
  /** The wait before the next try. Unset when the ticket is deferred instead. */
  retryInMs?: number;
  deferred: boolean;
}

/** Where infrastructure faults are recorded. The night fills it in with its event log. */
export interface FaultLogPort {
  record(ticketId: string, note: InfraFaultNote): Promise<void>;
}

export interface TicketPorts {
  ledger: TicketLedgerPort;
  faults?: FaultLogPort;
  clock: ClockPort;
  git: GitPort;
  forge: ForgePort;
  gate: GatePort;
  worker: CodingWorkerPort;
  checks: ChecksPort;
  skeptic: SkepticPort;
}
