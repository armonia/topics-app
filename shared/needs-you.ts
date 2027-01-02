/**
 * THE ONE LIST OF WHAT WAITS FOR A PERSON (`GET /api/needs-you`).
 *
 * Four sources feed it: the cards of every board (`waitOnPerson`), the questions
 * agents asked while they go on (one row each, `shared/person-turns.ts`), the
 * entries of the waiting registry and the chats that ask for an answer. A thing
 * that lives in two places is ONE row: an entry that names an open card yields to
 * the card. The push badge counts these rows (`counts_on_bell`, in Rust); the Dock, the tray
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
  /** A card only: is it the person's, by the judgement the Board's number counts with (`person-wait.ts`). */
  yours?: boolean;
  /** The producer's suggested answer, when an entry gave one. */
  recommended?: string | null;
}

/** A wait nobody touched for this long, with no deadline ahead, is history: it stops counting. */
const STALE_AFTER_MS = 7 * 86_400_000;

export function isStaleWait(wait: { since: number | null; due: number | null }, now: number): boolean {
  return wait.since !== null && now - wait.since > STALE_AFTER_MS && !(wait.due !== null && wait.due > now);
}

/**
 * WHOSE IS A QUESTION BY ITS CLASS alone; the whole judgement on a card is `person-wait.ts`. `person`: a class only a
 * person can answer. `old`: a decision asked more than seven days ago, still valid or not nobody knows. `sorted`: a
 * technical one, or no class.
 */
export function cardCallOf(askClass: string | null | undefined, since: number | null, now: number): "person" | "old" | "sorted" {
  const cls = parseAskClass(askClass);
  if (!cls || !(PERSON_ASK_CLASSES as readonly string[]).includes(cls)) return "sorted";
  return cls === "decision" && isStaleWait({ since, due: null }, now) ? "old" : "person";
}

/** What the badges count: the lit subjects (default) or the rows of the needs-you list. */
export type DockCountMode = "lit" | "needs-you";
