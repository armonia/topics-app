/**
 * A PULL REQUEST THROWN OUT BY A RED THE QUEUE ALREADY KNOWS IS NOT ITS CARD'S.
 *
 * `scripts/ci-quarantine-queue.ts` writes on the `ci-state` branch what each merge group showed and
 * which tests are red on independent pull requests. Here the board reads it for one ejection: an
 * approved card waits while the repair is open, and its pull request goes back in the queue when the
 * repair is on main. Nothing is spared: the next group runs every test again.
 */
import type { Database } from "bun:sqlite";
import { parseState, type State } from "../../shared/ci-quarantine";
import { runGit } from "../lib/run-git";

export type QueueRedVerdict =
  | { kind: "none" }
  /** The learner has not read this group yet: too early to blame the card. */
  | { kind: "unread" }
  | { kind: "hold"; tests: string[] }
  | { kind: "cured"; tests: string[] };

export type QueueRedGate = (repoPath: string, runId: number, ejectedAt: string | null) => Promise<QueueRedVerdict>;

/** How long a card waits for the learner to read its group. Past it, the learner is taken as down. */
export const UNREAD_MINUTES = 30;

/**
 * `repairedAt(test, since)` = when the board closed the repair card of that red, or null. A group that
 * carried a known red says nothing about the card, unless the card's own diff reaches a red test.
 */
export function judgeQueueRed(
  state: State, runId: number, ejectedAt: string | null, repairedAt: (test: string, since: string) => string | null, now: Date = new Date(),
): QueueRedVerdict {
  // No run ever read: this repository has no learner, the queue is judged as before.
  if (!state.queueRuns?.length) return { kind: "none" };
  const left = ejectedAt ? Date.parse(ejectedAt) : NaN;
  const seen = state.queueRuns.find((r) => r.id === String(runId));
  if (!seen) return now.getTime() - left < UNREAD_MINUTES * 60_000 ? { kind: "unread" } : { kind: "none" };
  if (seen.own.length) return { kind: "none" };
  const standing: string[] = [];
  const cured: string[] = [];
  for (const test of new Set(seen.reds.map((r) => r.test))) {
    const open = state.queue?.find((q) => q.id === test);
    const gone = state.queueCured?.find((c) => c.id === test && Date.parse(c.at) > left);
    if (open) {
      const at = repairedAt(test, open.since);
      if (!at) standing.push(test);
      // An ejection later than the repair is not explained by it: judged as any other.
      else if (Date.parse(at) > left) cured.push(test);
    } else if (gone) cured.push(test);
  }
  if (standing.length) return { kind: "hold", tests: standing };
  return cured.length ? { kind: "cured", tests: cured } : { kind: "none" };
}

/** The state from the checkout's `origin/ci-state`, the repair cards from the board. */
export function createQueueRedGate(db: Database): QueueRedGate {
  return async (repoPath, runId, ejectedAt) => {
    const git = (args: string[]) => runGit(repoPath, args, { timeoutMs: 60_000, env: { GIT_TERMINAL_PROMPT: "0" } });
    if ((await git(["fetch", "--quiet", "origin", "ci-state"])).code !== 0) return { kind: "none" };
    const r = await git(["show", "FETCH_HEAD:quarantine.json"]);
    if (r.code !== 0) return { kind: "none" };
    return judgeQueueRed(parseState(r.stdout), runId, ejectedAt, (test, since) => repairClosedAt(db, test, since));
  };
}

/** A recurrence reopens the same card (its key keeps the first date): the test names it, the date of the close decides. */
export function repairClosedAt(db: Database, test: string, since: string): string | null {
  const row = db.query(
    "SELECT completed_at AS at FROM tasks WHERE claude_task_id LIKE 'ci-queue-red:%' AND instr(claude_task_id, ':' || ? || ':') > 0 AND status = 'done' AND completed_at >= ? ORDER BY completed_at DESC LIMIT 1",
  ).get(test, since) as { at: string } | null;
  return row?.at ?? null;
}
