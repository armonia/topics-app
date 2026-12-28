/**
 * THE LIST BEHIND `GET /api/needs-you`: cards of every board, entries of the
 * waiting registry and chats that wait for an answer, folded into one row per
 * thing (`mergeNeedsYou`). Pure over its inputs: the route and the badge pass
 * what they read.
 */
import { mergeNeedsYou, type NeedsYouReason, type NeedsYouRow } from "../../shared/needs-you";
import type { AttentionSnapshot } from "../../shared/attention";
import { TASK_SUBJECT_PREFIX, TERMINAL_SUBJECT_PREFIX, TOPIC_SUBJECT_PREFIX } from "../../shared/attention";
import { cardWaitsOnPerson, type CardReviewPlace } from "../../shared/review-place-field";
import type { WaitingEntry } from "./waiting-items";

export interface NeedsYouCard {
  id: string;
  text: string;
  waitOnPerson?: { reason: string } | null;
  reviewPlace?: CardReviewPlace;
  humanAskClass?: string | null;
  /** ISO date the card entered review or was last touched. */
  since?: string | null;
}

const ENTRY_REASON: Record<string, NeedsYouReason> = { decisione: "decision", spesa: "spend", pubblico: "public", vista: "sign-off" }; // allow-italian: the registry's wire values

const CARD_REASONS: readonly string[] = ["question", "human_ask", "waits", "review", "parked"];

const ms = (iso: string | null | undefined): number | null => {
  const n = iso ? Date.parse(iso) : NaN;
  return Number.isFinite(n) ? n : null;
};

export function collectNeedsYou(src: {
  cards: readonly NeedsYouCard[];
  entries: readonly WaitingEntry[];
  /** Snapshots of the attention store; only the chats and terminals that wait for an answer enter. */
  snapshots: readonly AttentionSnapshot[];
  /** The name of a chat or terminal subject, when known. */
  nameOf?: (subject: string) => string | null;
}): NeedsYouRow[] {
  const rows: NeedsYouRow[] = [];
  for (const c of src.cards) {
    const reason = c.waitOnPerson?.reason;
    if (!cardWaitsOnPerson(c) || !reason || !CARD_REASONS.includes(reason)) continue;
    rows.push({
      key: `${TASK_SUBJECT_PREFIX}${c.id}`, source: "card", title: c.text, reason: reason as NeedsYouReason,
      class: c.humanAskClass ?? null, due: null, since: ms(c.since), link: `#task=${c.id}`, taskId: c.id,
    });
  }
  for (const e of src.entries) {
    rows.push({
      key: `entry:${e.id}`, source: "entry", title: e.title, reason: ENTRY_REASON[e.tipo] ?? "decision",
      class: null, due: e.due ?? null, since: e.at, link: e.link, taskId: e.taskId ?? null, recommended: e.recommended ?? null,
    });
  }
  for (const s of src.snapshots) {
    if (s.state !== "needs-you") continue;
    if (!s.subject.startsWith(TOPIC_SUBJECT_PREFIX) && !s.subject.startsWith(TERMINAL_SUBJECT_PREFIX)) continue;
    rows.push({
      key: s.subject, source: "chat", title: src.nameOf?.(s.subject) ?? s.detail ?? s.subject, reason: "chat",
      class: null, due: null, since: ms(s.since), link: null, taskId: null,
    });
  }
  return mergeNeedsYou(rows);
}
