/**
 * The CLASS of a question for a person (`human_ask`), declared by whoever asks.
 *
 * Reading a question's words to guess who owns it is a regex over prose; the
 * asker already knows. A class says it once, and every reader (the automatic
 * land, the reviewer, the needs-you count) reads the same word.
 *
 * - person classes: only a person can answer (something to look at, money,
 *   anything public, real people's data, something irreversible, a decision
 *   that is another person's);
 * - `technical`: a doubt the system can settle by itself;
 * - `system`: written by the server (a CI that does not clear, a card parked),
 *   never by an agent. It waits for a person like any other ask.
 */
export const PERSON_ASK_CLASSES = ["visual", "money", "public", "people", "irreversible", "decision"] as const;
export const ASK_CLASSES = [...PERSON_ASK_CLASSES, "technical", "system"] as const;
export type AskClass = (typeof ASK_CLASSES)[number];

/** `raw` as an ask class, or `null` when it is not one (absent, empty, unknown). */
export function parseAskClass(raw: unknown): AskClass | null {
  if (typeof raw !== "string") return null;
  const v = raw.trim().toLowerCase();
  return (ASK_CLASSES as readonly string[]).includes(v) ? (v as AskClass) : null;
}

/**
 * Does a question of this class belong to a person? `true` for the person
 * classes, `false` for `technical`, and `null` for `system`: that class says
 * who WROTE the question, not who owns it, so the words still decide.
 */
export function askClassNeedsPerson(cls: AskClass): boolean | null {
  if (cls === "system") return null;
  return cls !== "technical";
}

/** The `reservedAskClasses` setting as a clean list: unknown names dropped, duplicates folded. */
export function parseReservedAskClasses(raw: unknown): AskClass[] {
  const list = typeof raw === "string" ? safeJsonList(raw) : Array.isArray(raw) ? raw : [];
  const out: AskClass[] = [];
  for (const item of list) {
    const c = parseAskClass(item);
    if (c && !out.includes(c)) out.push(c);
  }
  return out;
}

/** A list written as JSON (`["a","b"]`) or as plain words separated by commas. */
export function readList(raw: string): unknown[] {
  const text = raw.trim();
  if (text.startsWith("[")) {
    try {
      const v: unknown = JSON.parse(text);
      return Array.isArray(v) ? v : [];
    } catch {
      return [];
    }
  }
  return text.split(",");
}

const safeJsonList = readList;

/**
 * The gate of a `human_ask` at the door. With no reserved classes declared an
 * ask needs no class (today's behaviour); with some, an ask without a valid
 * class is refused. Returns the refusal, or `null` when the ask may pass.
 */
export function askClassRefusal(
  ask: unknown,
  rawClass: unknown,
  reserved: readonly AskClass[],
): string | null {
  if (reserved.length === 0) return null;
  if (typeof ask !== "string" || ask.trim() === "") return null;
  if (parseAskClass(rawClass)) return null;
  return `human_ask needs a class (human_ask_class), one of: ${ASK_CLASSES.join(", ")}`;
}

/**
 * The classes of a question put to the person from a chat (`ask_open_question`,
 * `ask_user_question`). Same words as `human_ask`, always required there: a
 * `technical` doubt is not the person's, and `system` is the server's.
 */
export type PersonAskClass = (typeof PERSON_ASK_CLASSES)[number];

/** The class as a card's thread prints it, in the language of the lines around it. */
const CLASS_WORDS: Record<PersonAskClass, string> = {
  visual: "da vedere", money: "soldi", public: "pubblico", people: "persone", irreversible: "irreversibile", decision: "decisione", // allow-italian: thread text read by the person
};
const CLASS_LEAD = "Classe: "; // allow-italian: thread text read by the owner

/** The last line of a question carried from its chat to a card: the only place there that still says the class. */
export const askClassLine = (cls: PersonAskClass): string => CLASS_LEAD + CLASS_WORDS[cls];

/** The class `askClassLine` wrote at the end of `text`, if any. */
export function askClassOfText(text: string | null | undefined): PersonAskClass | null {
  const said = (text ?? "").trimEnd();
  return PERSON_ASK_CLASSES.find((cls) => said.endsWith(askClassLine(cls))) ?? null;
}

 // allow-italian: the words agents write, matched by value
 // allow-italian: the words agents write, matched by value

