/**
 * WHAT THE SERVER ITSELF STARTS, AND FOR WHOM.
 *
 * A command the server spawns (a chat's `bash`, a card's pre-review check, a
 * hook) is a child of the server: without this register its CPU reads as the
 * engine's, and once it has ended nothing names it at all. A spawner says whose
 * the process is while it runs, and how much CPU it used when it ends.
 */

export type JobOwner =
  | { kind: "session"; sessionKey: string }
  | { kind: "card"; taskId: string }
  /** Work of nobody's chat: a hook, a scheduled delivery, a sweep. */
  | { kind: "automation"; name: string };

export interface ServerJob { pid: number; owner: JobOwner }

export interface EndedJob extends ServerJob {
  /** The process that reaped it: its children counter holds this CPU. */
  reaper: number;
  /** User plus system time of the whole tree it waited for. */
  cpuSeconds: number;
  at: number;
}

/** Longer than the widest window the tree measures over. */
const KEEP_MS = 120_000;

const live = new Map<number, JobOwner>();
let ended: EndedJob[] = [];

/** The session-consumption key a job is billed to. */
export function unitKeyOf(owner: JobOwner): string {
  if (owner.kind === "session") return owner.sessionKey;
  return owner.kind === "card" ? `card:${owner.taskId}` : `automation:${owner.name}`;
}

export function recordEndedJob(job: EndedJob): void {
  ended = ended.filter((e) => job.at - e.at < KEEP_MS);
  ended.push(job);
}

export function listEndedJobs(): EndedJob[] {
  return ended;
}

export function listServerJobs(): ServerJob[] {
  return [...live].map(([pid, owner]) => ({ pid, owner }));
}

/** Call when the process starts; call the result once, with its CPU seconds where the spawn API gives them. */
export function trackServerJob(pid: number, owner: JobOwner): (cpuSeconds?: number | null) => void {
  live.set(pid, owner);
  return (cpuSeconds) => {
    live.delete(pid);
    if (cpuSeconds) recordEndedJob({ pid, owner, reaper: process.pid, cpuSeconds, at: Date.now() });
  };
}

/** `resourceUsage()` of an exited `Bun.spawn`, as seconds; null where it is not given. */
export function cpuSecondsOf(proc: { resourceUsage?: () => { cpuTime: { total: number | bigint } } | undefined }): number | null {
  const total = proc.resourceUsage?.()?.cpuTime.total;
  return total === undefined ? null : Number(total) / 1e6;
}

/** @internal Test seam: the register is process-wide, a test file is not. */
export function _resetServerJobs(): void {
  live.clear();
  ended = [];
}
