/**
 * THE ONE LIST OF WHAT WAITS FOR A PERSON (`GET /api/needs-you`).
 *
 * Four sources feed it: the cards of every board (`waitOnPerson`), the questions
 * agents asked while they go on (one row each, `shared/person-turns.ts`), the
 * entries of the waiting registry and the chats that ask for an answer. A thing
 * that lives in two places is ONE row: an entry that names an open card yields to
 * the card. The push badge counts these rows (`countsOnBell`); the Dock, the tray
 * and the PWA badge do when the `dockCount` setting is `needs-you`.
 */

import { parseAskClass, PERSON_ASK_CLASSES } from "./ask-class";

export type NeedsYouSource = "card" | "entry" | "chat";

/** Why a row is there. Automation rows are not in the list: they are not a person's turn. */
export const NEEDS_YOU_REASONS = ["question", "human_ask", "waits", "review", "parked", "decision", "spend", "public", "sign-off", "chat"] as const;
export type NeedsYouReason = (typeof NEEDS_YOU_REASONS)[number];

export interface NeedsYouRow {
  /** Stable identity: `task:<id>`, `question:<id>`, `entry:<id>` or `topic:<id>`. */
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

/** A wait nobody touched for this long, with no deadline ahead, is history: it stops counting. */
const STALE_AFTER_MS = 7 * 86_400_000;

export function isStaleWait(wait: { since: number | null; due: number | null }, now: number): boolean {
  return wait.since !== null && now - wait.since > STALE_AFTER_MS && !(wait.due !== null && wait.due > now);
}

/**
 * WHOSE IS A CARD THAT WAITS, for the bell and for the badge of the phone. `person`: its question has a class only a
 * person can answer. `old`: a decision asked more than seven days ago, still valid or not nobody knows. `sorted`: no
 * question, a technical one, or one with no class: whoever runs the board sorts it, and the board still counts it.
 */
export function cardCallOf(askClass: string | null | undefined, since: number | null, now: number): "person" | "old" | "sorted" {
  const cls = parseAskClass(askClass);
  if (!cls || !(PERSON_ASK_CLASSES as readonly string[]).includes(cls)) return "sorted";
  return cls === "decision" && isStaleWait({ since, due: null }, now) ? "old" : "person";
}

/** Is the row one of those the bell counts? The cards only a person can decide, the chats that ask, the entries not gone stale. */
export function countsOnBell(row: Pick<NeedsYouRow, "source" | "reason" | "class" | "since" | "due">, now: number): boolean {
  if (row.source === "card") return row.reason !== "parked" && cardCallOf(row.class, row.since, now) === "person";
  return row.source !== "entry" || !isStaleWait(row, now);
}

/** What the badges count: the lit subjects (default) or the rows of the needs-you list. */
export type DockCountMode = "lit" | "needs-you";
