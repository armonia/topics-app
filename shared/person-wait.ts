/**
 * IS A WAITING CARD REALLY THE PERSON'S? The judgement, apart from the card: the facts are read off it by who holds it
 * whole. The client does in `client/src/lib/personWait.ts` (the Board's tile, «Per te», the bell, chats and projects),
 * the server in `native/server-tasks/src/pure/person_wait.rs` (the badge of the phone), on the same examples:
 * `person-wait.cases.json`. A rule changed on one side alone turns the other side's test red.
 */
import { parseAskClass } from "./ask-class";
import { cardCallOf, isStaleWait } from "./needs-you";

/**
 * `news` asks nothing; the others say why somebody else, or nobody, has to deal with the card. `unclear`: it is for the
 * person, but what they would read is not a question that stands by itself. Its asker has a day to say it again: after
 * that the card comes back as it is, because a question nobody rewrites must not be lost.
 */
export type NotPerson = "unclear" | "news" | "automatic" | "noQuestion" | "sorted" | "stopped" | "old";

/** The kinds an asker declares for what only a person's hands can do. */
export const HANDS_KINDS: ReadonlySet<string> = new Set(["password", "phone", "hands"]);

/** What is never put aside for its words: a bill or a loss waits for nobody's rewriting. */
const NEVER_ASIDE: ReadonlySet<string> = new Set(["money", "irreversible"]);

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
  /** Does its row say what is asked? Called only for a card that is the person's: it reads the thread. */
  readable: () => boolean;
  /** The class said by the question on screen itself, which may not be the card's: one asked at work, or in the thread. */
  saidClass: () => string | null | undefined;
  /** Until when an unclear one is put aside (epoch ms), said by the server: a day from its question, or from the update. */
  unclearUntil: number | null;
}

const sentencesOf = (text: string): string[] => text.split(/(?<=[.!?])\s+/);

/**
 * Questions whose object is a bare pronoun: they say nothing away from the text around them. By shape, with no list of
 * verbs: an Italian «la»/«le» is a pronoun before a word in -o (an article there takes -a, -e or -i, bar four nouns), a
 * «lo» is one where the article would be «il». «Lo sposto» reads as an article and stays a question.
 */
const BARE_OBJECT: readonly RegExp[] = [
  /^(?:(?:me|te|ce|ve) (?:lo|la|li|le)|li|l[ae] (?!(?:mano|foto|moto|radio)\b)\p{L}+o|lo (?!s[^aeiou]|z|gn|ps|x|y|i[aeiou])\p{L}+)(?!\p{L})/iu, // allow-italian: the shape of Italian pronouns
  /^(?:shall|should|can|may|do) i \p{L}+ (?:it|them)\b/iu,
];
const MIN_WORDS = 5;

/** Can the question be read alone in a list? */
const standsAlone = (question: string): boolean =>
  !question.trim().endsWith("?") || (question.trim().split(/\s+/).length >= MIN_WORDS && !BARE_OBJECT.some((shape) => shape.test(question.trim())));

/** Does the text open with a question that can be read alone? What comes after it explains it, or quotes somebody. */
export function asksAlone(ask: string): boolean {
  const first = sentencesOf(ask)[0]!;
  return first.trim().endsWith("?") && standsAlone(first);
}

/**
 * THE SENTENCE THAT ASKS: the first when it can be read alone, else the last one ending in a question mark; and the rest
 * of the text apart. Nothing is rewritten and nothing is lost; a text with no question mark is left whole.
 */
export function splitAsk(ask: string): { title: string; lead: string | null } {
  const sentences = sentencesOf(ask);
  const at = asksAlone(ask) ? 0 : sentences.findLastIndex((s) => s.trim().endsWith("?"));
  if (at < 0 || sentences.length < 2) return { title: ask, lead: null };
  return { title: sentences[at]!, lead: sentences.filter((_, i) => i !== at).join(" ") };
}

/** Null: the card is the person's. */
export const notPersonOf = (card: PersonWaitFacts, now: number): NotPerson | null =>
  notForPerson(card, now) ?? (neverAside(card) || (card.unclearUntil !== null && card.unclearUntil <= now) || card.readable() ? null : "unclear");

const neverAside = (card: PersonWaitFacts): boolean => NEVER_ASIDE.has(card.askClass ?? "") || NEVER_ASIDE.has(card.saidClass() ?? "");

function notForPerson(card: PersonWaitFacts, now: number): NotPerson | null {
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
