/**
 * IS A WAITING CARD REALLY THE PERSON'S? The judgement, apart from the card: the facts are read off it by who holds it
 * whole. The client does in `client/src/lib/personWait.ts` (the Board's tile, «Per te», the bell, chats and projects),
 * the server in `native/server-tasks/src/pure/person_wait.rs` (the badge of the phone), on the same examples:
 * `person-wait.cases.json`. A rule changed on one side alone turns the other side's test red.
 */
import { parseAskClass } from "./ask-class";
import { cardCallOf, isStaleWait } from "./needs-you";

/** `news` asks nothing; the others say why somebody else, or nobody, has to deal with the card. */
export type NotPerson = "news" | "automatic" | "noQuestion" | "sorted" | "stopped" | "old";

/** The kinds an asker declares for what only a person's hands can do. */
export const HANDS_KINDS: ReadonlySet<string> = new Set(["password", "phone", "hands"]);

/** What a card says of its own question. */
export interface PersonWaitFacts {
  /** A scheduled job's own alarm, which no agent wrote to the person. */
  automatic: boolean;
  /** Somebody has to unblock the card, not to judge it. */
  stopped: boolean;
  /** What the asker declared: a choice, a password, news. */
  kind: string | null | undefined;
  askClass: string | null | undefined;
  /** A question somebody wrote to the person. */
  asked: boolean;
  /** Its only question offers nothing but the merge orders the server carries out itself. */
  landOrderOnly: boolean;
  /** Any trace of a question: the one above, a note of a wait, a delivery's own «Decisione» line. */
  anyQuestion: boolean;
  /** Since when it waits (epoch ms). */
  since: number | null;
}

/** Null: the card is the person's. */
export function notPersonOf(card: PersonWaitFacts, now: number): NotPerson | null {
  if (card.automatic) return "automatic";
  if (card.kind === "news") return "news";
  if (card.stopped) return "stopped";
  if (card.askClass === "technical" || card.askClass === "system") return "sorted";
  if (card.kind && HANDS_KINDS.has(card.kind)) return null;
  if (!card.anyQuestion) return "noQuestion";
  // A question written to the person counts with no class too: «Per te» shows it and Enter confirms its answer. It ages
  // like a decision. A bare merge order and a delivery's own «Decisione» line stay with whoever runs the board.
  if (!parseAskClass(card.askClass)) {
    if (card.landOrderOnly || !card.asked) return "sorted";
    return isStaleWait({ since: card.since, due: null }, now) ? "old" : null;
  }
  const call = cardCallOf(card.askClass, card.since, now);
  return call === "person" ? null : call;
}
