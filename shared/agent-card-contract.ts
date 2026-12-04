/**
 * THE CONTRACT OF A CARD AN AGENT OPENS (card a7ba2d05).
 *
 * A card born from an agent has to carry what lets it finish on its own:
 * context (a description), a place to work (a real board, so a directory), an
 * executable acceptance bar, and where it came from. Today a card that lacks
 * them is NOT refused (outside callers have not been updated yet): it is born
 * flagged, with a system comment saying what is missing, and the same list is
 * shown on the card. The refusal arrives when the callers are updated.
 */

export type AgentCardGap = "context" | "directory" | "bar" | "source";

/** Fewer characters than this is a title restated, not context. */
const MIN_CONTEXT_CHARS = 20;

export interface AgentCardFacts {
  description?: string | null;
  bar?: string | null;
  source?: string | null;
  /** True when the card sits on a real board (not `_auto` / `_none`). */
  hasDirectory: boolean;
}

/** What is still missing, in a fixed order. */
export function agentCardGaps(card: AgentCardFacts): AgentCardGap[] {
  const gaps: AgentCardGap[] = [];
  if ((card.description ?? "").trim().length < MIN_CONTEXT_CHARS) gaps.push("context");
  if (!card.hasDirectory) gaps.push("directory");
  if (!(card.bar ?? "").trim()) gaps.push("bar");
  if (!(card.source ?? "").trim()) gaps.push("source");
  return gaps;
}

const GAP_SENTENCES: Record<AgentCardGap, string> = {
  context: `a description with the context (at least ${MIN_CONTEXT_CHARS} characters)`,
  directory: "a real board with a working directory (board_id / project)",
  bar: "an executable acceptance bar (`bar`: the check that says it is done)",
  source: "where it comes from (`source`: the session or channel opening it)",
};

/** How the system comment starts: the key to find it again on the card. */
export const INCOMPLETE_CARD_NOTICE_PREFIX = "Incomplete card:";

/** The system comment written on a card born incomplete. */
export function incompleteCardNotice(gaps: readonly AgentCardGap[]): string {
  return `${INCOMPLETE_CARD_NOTICE_PREFIX} an agent opened it without ${gaps.map((g) => GAP_SENTENCES[g]).join("; ")}. It was accepted for now; the creation will be refused once the callers send these fields.`;
}

/**
 * THE CEILING ON AUTOMATIC CARDS. A card opened by automation (`agent:*`,
 * `cron:*`) has to say why it exists: it blocks another card, it comes from a
 * person's request, or it is a defect users see. A cure that blocks nothing is
 * a comment on the card that causes it, or a line in the report.
 */
export type AutomationCardReason = "blocks" | "request" | "product";

/** Prefixes of a `source` that points at a person's own message or reminder. */
export const PERSON_SOURCE_PREFIXES = ["message:", "reminder:"] as const;

/** `source` of the script that mirrors a person's reminders into cards; it sends one fingerprint per reminder. */
export const REMINDER_SYNC_SOURCE = "task-sync";

export interface AutomationCardFacts {
  blocks?: string | null;
  source?: string | null;
  kind?: string | null;
}

/** The reason a card of automation declares, or `null` when it declares none. */
export function automationCardReason(card: AutomationCardFacts): AutomationCardReason | null {
  if ((card.blocks ?? "").trim()) return "blocks";
  const source = (card.source ?? "").trim().toLowerCase();
  if (PERSON_SOURCE_PREFIXES.some((p) => source.startsWith(p) && source.length > p.length)) return "request";
  // The reminder sync mirrors a person's own reminders: the reminder is the request.
  if (source === REMINDER_SYNC_SOURCE || source.startsWith(`${REMINDER_SYNC_SOURCE}:`)) return "request";
  if ((card.kind ?? "").trim().toLowerCase() === "product") return "product";
  return null;
}

/** The 409 text: it says what to send, so the caller never has to guess. */
export const AUTOMATION_CARD_REFUSAL =
  "No card without a reason. An automated card is born only if it blocks another card (`blocks`: the id), "
  + "comes from a person's request (`source`: `message:<id>` or `reminder:<id>`), or is a defect users see (`kind: \"product\"`). "
  + "A cure that blocks nothing is not a card: note it in your report, or comment on the card that causes it.";
