/**
 * What a synchronous burst of "is somebody inside?" questions would otherwise
 * re-read per folder: the sub-agent cwds and the row index. `[LAG]` 17/12/2026
 * (card 63b071f3): the cap and root passes paid one SQL query twice plus a
 * realpath of EVERY row for each worktree, a quadratic walk of seconds on the
 * loop. The memo lives until the end of the current microtask checkpoint, so a
 * burst shares one read and nothing is ever stale across an `await`.
 */
import { realpathSync } from "node:fs";

type Index = { exact: Map<string, string>; canon: Map<string, string> };
type Rows = { id: string; absPath: string }[];

export function createBurstReads(
  db: { prepare(sql: string): { all(...args: unknown[]): unknown[] } },
  graceMs: number,
  listRows: () => Rows,
  canonicalPath: (p: string) => string = (p) => { try { return realpathSync(p); } catch { return p; } },
) {
  let burst: { kids?: string[]; index?: Index } | null = null;
  const inBurst = (): NonNullable<typeof burst> => {
    if (!burst) { burst = {}; queueMicrotask(() => { burst = null; }); }
    return burst;
  };
  const runningSubagentCwds = (): string[] => {
    const b = inBurst();
    if (b.kids) return b.kids;
    try {
      const since = new Date(Date.now() - graceMs).toISOString();
      const kids = db.prepare(
        "SELECT cwd FROM subagents WHERE state = 'running' OR ended_at IS NULL OR ended_at > ?",
      ).all(since) as { cwd: string }[];
      b.kids = kids.map((k) => k.cwd);
    } catch { b.kids = []; /* table absent in old hosts: nothing to protect */ }
    return b.kids;
  };
  const rowIndex = (): Index => {
    const b = inBurst();
    if (!b.index) {
      const exact = new Map<string, string>();
      const canon = new Map<string, string>();
      for (const w of listRows()) {
        if (!exact.has(w.absPath)) exact.set(w.absPath, w.id);
        const c = canonicalPath(w.absPath);
        if (!canon.has(c)) canon.set(c, w.id);
      }
      b.index = { exact, canon };
    }
    return b.index;
  };
  return { runningSubagentCwds, rowIndex };
}
