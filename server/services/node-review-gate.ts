/**
 * WHAT IS ASKED BEFORE A NODE DELIVERY TAKES A MEASURING SLOT.
 *
 * GitHub has often measured the very commit a node delivers: measuring it again
 * on this machine only queues it behind the other measures and their load
 * brakes. Seven deliveries already green sat in progress for hours that way.
 * So the delivered commit's CI is read first, and the wait that is left (CI
 * still running, or a slot to free) has a ceiling kept on the card row, which a
 * restart does not start over.
 */
import type { Database } from "bun:sqlite";
import type { CommitCi } from "./commit-ci-green";

/** The CI of a delivered commit, already judged for this card: `red` is what the agent reads, null = not its own. */
export type DeliveryCi =
  | { state: "green" | "running" | "unlisted" | "absent" | "unread" }
  | { state: "red"; red: string | null; failed: string[] };

/** The ceiling of one round's wait, as written on the card. */
export interface ReviewWaitStore {
  read(taskId: string): { key: string; until: number } | null;
  write(taskId: string, key: string, until: number): void;
  clear(taskId: string): void;
}

export function sqliteReviewWaitStore(db: Database): ReviewWaitStore {
  return {
    read(taskId) {
      const row = db.query("SELECT review_wait_key AS key, review_wait_until AS until FROM tasks WHERE id = ?").get(taskId) as { key: string | null; until: string | null } | null;
      const until = Date.parse(row?.until ?? "");
      return row?.key && !Number.isNaN(until) ? { key: row.key, until } : null;
    },
    write(taskId, key, until) {
      db.run("UPDATE tasks SET review_wait_key = ?, review_wait_until = ? WHERE id = ?", [key, new Date(until).toISOString(), taskId]);
    },
    clear(taskId) {
      db.run("UPDATE tasks SET review_wait_key = NULL, review_wait_until = NULL WHERE id = ?", [taskId]);
    },
  };
}

/** The red of GitHub's CI in the words the agent reads: the failed jobs by name, on the first line. */
export function githubRedMessage(commit: string, ci: Extract<CommitCi, { state: "red" }>): string {
  const names = ci.failed.map((n) => `**${n}**`).join(", ");
  const log = ci.url ? `\nLog: ${ci.url}` : "";
  return `CI di GitHub rossa sul commit consegnato \`${commit.slice(0, 8)}\`: ${names}.${log}`; // allow-italian: the agent-facing wording is the data
}
