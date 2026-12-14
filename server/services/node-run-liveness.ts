/**
 * The node's own sign of life for a run, sent with every report as `aliveAt`.
 *
 * The report alone (status, comments, usage) stays still during a long build that
 * prints nothing, so the stall rule (`node-run-stall.ts`) would bury a run that is
 * working. The node sees what the origin cannot: a process whose cwd is inside the
 * run's worktree (the agent, or the build it launched) is a beat NOW; without one,
 * the newest change among the worktree's top-level entries is the last beat.
 */
import { readdirSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, relative } from "node:path";
import { readProcessCwds } from "../lib/run-leftovers";

export interface LivenessDeps {
  cwds: () => Promise<Map<number, string>>;
  now: () => number;
  /** Newest mtime (ms) of the directory and its direct entries, `null` when it cannot be read. */
  touchedAt: (dir: string) => number | null;
}

function inside(dir: string, cwd: string): boolean {
  const rel = relative(dir, cwd);
  return !rel.startsWith("..") && !isAbsolute(rel);
}

/** Shallow on purpose: it runs at every poll, and a walk of node_modules would cost more than the run. */
export function newestTopLevelMtime(dir: string): number | null {
  try {
    let newest = statSync(dir).mtimeMs;
    for (const name of readdirSync(dir)) {
      try { newest = Math.max(newest, statSync(join(dir, name)).mtimeMs); } catch { /* gone meanwhile */ }
    }
    return Math.floor(newest);
  } catch { return null; }
}

const defaultDeps: LivenessDeps = { cwds: readProcessCwds, now: Date.now, touchedAt: newestTopLevelMtime };

/** When the run last showed life on this node (ms), `null` when there is no worktree to look at. */
export async function runAliveAt(worktreePath: string | null | undefined, deps: LivenessDeps = defaultDeps): Promise<number | null> {
  if (!worktreePath || !isAbsolute(worktreePath)) return null;
  let root = worktreePath;
  try { root = realpathSync(worktreePath); } catch { /* gone: match the literal path */ }
  try {
    for (const cwd of (await deps.cwds()).values()) {
      if (inside(root, cwd) || inside(worktreePath, cwd)) return deps.now();
    }
  } catch { /* no process table: fall back to the files */ }
  return deps.touchedAt(worktreePath);
}
