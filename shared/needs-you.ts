/**
 * THE ONE LIST OF WHAT WAITS FOR A PERSON (`GET /api/needs-you`).
 *
 * Three sources feed it: the cards of every board (`waitOnPerson`), the entries
 * of the waiting registry and the chats that ask for an answer. A thing that
 * lives in two places is ONE row: an entry that names an open card yields to the
 * card. The Dock, the tray, the PWA badge and the push badge count these rows
 * when the `dockCount` setting is `needs-you`.
 */

export type NeedsYouSource = "card" | "entry" | "chat";

/** Why a row is there. Automation rows are not in the list: they are not a person's turn. */
export const NEEDS_YOU_REASONS = ["question", "human_ask", "waits", "review", "parked", "decision", "spend", "public", "sign-off", "chat"] as const;
export type NeedsYouReason = (typeof NEEDS_YOU_REASONS)[number];

export interface NeedsYouRow {
  /** Stable identity: `task:<id>`, `entry:<id>` or `topic:<id>`. */
  key: string;
  source: NeedsYouSource;
  title: string;
  reason: NeedsYouReason;
  /** The ask class (`shared/ask-class.ts`), when one was declared. */
  class: string | null;
  /** By when it is the person's turn (epoch ms). */
  due: number | null;
  /** Since when it waits (epoch ms). */
  since: number | null;
  link: string | null;
  /** The card the row is about, when it is about one. */
  taskId: string | null;
  /** The producer's suggested answer, when an entry gave one. */
  recommended?: string | null;
}

/** One row per card: when a card and an entry name the same task, the card wins. */
export function mergeNeedsYou(rows: readonly NeedsYouRow[]): NeedsYouRow[] {
  const cardIds = new Set(rows.filter((r) => r.source === "card" && r.taskId).map((r) => r.taskId));
  // What the entry knows that the card does not: its deadline and its recommended answer.
  const lent = new Map<string, NeedsYouRow>();
  for (const r of rows) if (r.source !== "card" && r.taskId && cardIds.has(r.taskId)) lent.set(r.taskId, r);
  const seen = new Set<string>();
  const out: NeedsYouRow[] = [];
  for (const r of rows) {
    if (r.source !== "card" && r.taskId && cardIds.has(r.taskId)) continue;
    if (seen.has(r.key)) continue;
    seen.add(r.key);
    const from = r.source === "card" && r.taskId ? lent.get(r.taskId) : undefined;
    out.push(from ? { ...r, due: r.due ?? from.due, recommended: r.recommended ?? from.recommended ?? null } : r);
  }
  // Deadlines first (nearest first), then the longest wait.
  return out.sort((a, b) => {
    if (a.due !== null && b.due !== null) return a.due - b.due;
    if (a.due !== null) return -1;
    if (b.due !== null) return 1;
    return (a.since ?? Number.MAX_SAFE_INTEGER) - (b.since ?? Number.MAX_SAFE_INTEGER);
  });
}

/** What the badges count: the lit subjects (default) or the rows of the needs-you list. */
export type DockCountMode = "lit" | "needs-you";
