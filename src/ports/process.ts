/**
 * The operating system's process table, as the run lock and nw-guard need it
 * (SPEC section 6). A PID alone is not an identity, because PIDs are reused;
 * a PID plus the process's start time is.
 */
export interface ProcessIdentity {
  pid: number;
  /** An opaque start-time token: equal tokens mean the same process. */
  startTime: string;
}

export interface ProcessTable {
  isAlive(pid: number): boolean;
  /** The process's start-time token, or undefined when there is no such process. */
  startTime(pid: number): Promise<string | undefined>;
}

/** Whether `identity` still names a running process, not a newer one that reused its PID. */
export async function isSameProcessRunning(table: ProcessTable, identity: ProcessIdentity): Promise<boolean> {
  if (!table.isAlive(identity.pid)) return false;
  return (await table.startTime(identity.pid)) === identity.startTime;
}
