/**
 * Ports for one ticket's workflow (SPEC section 5). Every side effect of a
 * step goes through one of these, so tests run the whole workflow on
 * in-memory fakes. Each method that changes something must be safe to call
 * twice, because the step in flight at a crash runs again (SPEC section 6).
 */
import type { TicketStatus } from '../ticket/status.ts';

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

/** The ticket ledger. Moving a ticket to the status it already has is a no-op. */
export interface TicketLedgerPort {
  move(ticketId: string, to: TicketStatus): Promise<void>;
}

export interface Worktree {
  path: string;
  /** The commit the ticket started from, recorded the first time. */
  startCommit: string;
}

/** Local git, in the ticket's worktree on branch `nw/<server>`. */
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
  /** Pushes `commit` to `nw/<server>` with a lease. */
  push(server: string, commit: string): Promise<void>;
  /** Records `commit` as the branch's last accepted commit. */
  markAccepted(server: string, commit: string): Promise<void>;
  /** Returns the local branch to its last accepted commit, and returns that commit. */
  restoreBranch(server: string): Promise<string>;
}

/** The pull request host. Only the Gatekeeper's code calls it. */
export interface ForgePort {
  /** The open pull request for `nw/<server>`, created if there is none. Returns its number. */
  ensurePullRequest(server: string): Promise<number>;
}

export interface GateVerdict {
  green: boolean;
  /** The gate's issues, when it is red. They go back to the Surgeon. */
  issues: string[];
}

/** SonarQube's quality gate on the pull request. Reads only. */
export interface GatePort {
  /** Waits for the analysis of exactly `commit` on pull request `pr`, and returns the gate. */
  waitForGate(pr: number, commit: string): Promise<GateVerdict>;
}

export interface WorkerRequest {
  ticket: TicketSpec;
  worktree: string;
}

export interface RepairRequest extends WorkerRequest {
  /** 1 or 2. */
  attempt: number;
  /** Why the last attempt was turned down: the gate's issues or the Skeptic's reason. */
  feedback?: string;
}

/** The coding worker (Tirion, headless). Only its exit code is a fact. */
export interface CodingWorkerPort {
  prove(request: WorkerRequest): Promise<{ exitCode: number }>;
  repair(request: RepairRequest): Promise<{ exitCode: number }>;
}

/** Facts about the worktree, checked by code. */
export interface ChecksPort {
  /** Whether every one of `files` runs and passes. */
  runTests(worktree: string, files: readonly string[]): Promise<boolean>;
  /** Every probe's verdict on the server in the worktree: `true` when it passes. */
  runProbes(worktree: string, server: string): Promise<Record<string, boolean>>;
  /** Whether the server builds and all its tests pass. */
  buildAndTest(worktree: string): Promise<boolean>;
  sha256(worktree: string, file: string): Promise<string>;
}

export type SkepticVerdict = { verdict: 'ACCEPT'; reason: string } | { verdict: 'REJECT'; reason: string };

export interface SkepticRequest {
  ticket: TicketSpec;
  diff: string;
  /** The facts code checked, as JSON text. */
  evidence: string;
}

/** The Skeptic: an agent with no tools that tries to refute the repair. */
export interface SkepticPort {
  review(request: SkepticRequest): Promise<SkepticVerdict>;
}

export interface TicketPorts {
  ledger: TicketLedgerPort;
  git: GitPort;
  forge: ForgePort;
  gate: GatePort;
  worker: CodingWorkerPort;
  checks: ChecksPort;
  skeptic: SkepticPort;
}
