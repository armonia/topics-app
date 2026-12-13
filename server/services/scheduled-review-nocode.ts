/**
 * A card in review with no branch and no commit (research, an answer, a check made by hand): the scheduled
 * review has no diff to read, so it closes such a card only on PROOF written in the thread, and it never
 * closes one whose words touch money or real people, or after a person wrote on it. Pure: the thread goes in,
 * a decision comes out; the doors that close or send back are the pass's.
 */

/** One comment of the thread as the decision reads it. */
export interface ThreadLine {
  /** `agent` = the card's own writer; `person` = a human; `other` = system, dispatcher, reviewer. */
  role: "agent" | "person" | "other";
  content: string;
  /** ISO time; absent = unknown. */
  at?: string | null;
}

export interface NoCodeInput {
  title: string;
  description: string;
  humanAsk: string;
  thread: readonly ThreadLine[];
  /** When the card entered review (ISO). */
  reviewAt: string | null;
}

export type NoCodeDecision =
  | { kind: "close"; proof: string }
  /**
   * Stays with a person: the words touch money or real people, a person spoke, or a question is open. `ask` is the
   * open question when that is the whole reason: the pass may still answer it when it is technical.
   */
  | { kind: "person"; why: string; ask?: string }
  /** Goes back to its agent: nothing in the thread proves the work. */
  | { kind: "agent"; why: string };

/**
 * Spend and billing: an amount with a currency, or a word that only means money. Words that also say "cost" in a
 * technical sense (budget, spesa, costo, price in a tuning note) are left out: on a real board they matched 40% of
 * the cards and every one of them went to a person for nothing.
 */
const MONEY_WORDS = /((€|\$|£)\s?\d|\d\s?(€|£)|\b(euro|eur|usd|soldi|prezz[oi]|fattur\w*|pagament\w*|pagare|abbonament\w*|rimbors\w*|bonific\w*|stipend\w*|invoice|billing|refund|payment|subscription|salary|stripe)\b)/i;
/** Real people: customers, staff, candidates and the channels that reach them, and their data. Generic "person" and "user" are not it. */
const PEOPLE_WORDS = /\b(client[ei]|candidat\w*|dipendent\w*|destinatar\w*|whatsapp|telefon\w*|gdpr|dati personali|customers?|employees?|candidates?|recipients?|personal data)\b/i;

/**
 * Strong signals only, for the long description: a currency amount or a person's data. On a real board the
 * description of a technical card names WhatsApp, customers or candidates as context in a third of the cards (12
 * of 40 people-matches), and each of them went to a person for nothing; the title and the open question are
 * what the card is about.
 */
const STRONG_DESCRIPTION = /((€|\$|£)\s?\d|\d\s?(€|£)|\b(iban|gdpr|dati personali|personal data|fattur\w*|invoice)\b)/i;

/** Does the card's own text touch money or real people? Title and open question by words, the description by strong signals. */
export function touchesPeopleOrMoney(input: Pick<NoCodeInput, "title" | "description" | "humanAsk">): "money" | "people" | null {
  const head = `${input.title}\n${input.humanAsk}`;
  if (MONEY_WORDS.test(head)) return "money";
  if (PEOPLE_WORDS.test(head)) return "people";
  const strong = STRONG_DESCRIPTION.exec(input.description);
  if (strong) return /iban|gdpr|dati personali|personal data/i.test(strong[0]) ? "people" : "money";
  return null;
}

/** A commit id: seven to forty hex digits holding both a digit and a letter (a bare number is a date or a count). */
const SHA = /\b(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,40}\b/;
const COMMIT_CONTEXT = /\b(commit|sha|merge|main|origin|landed|unit[oa])\b/i;
/**
 * What counts as proof, and nothing looser: a command with its exit 0 on the same line, a commit id named next to a
 * word that says what it is, or a link to a pull request or a CI run. A bare link, a PR number, a file and line or a
 * block of prose are claims, not proof (on a real board such lines closed cards a person later found unproven).
 */
const EXIT_ZERO = /`[^`]+`[^\n]*\bexit(?: code)?\s*[:=]?\s*0\b|\bexit(?: code)?\s*[:=]?\s*0\b[^\n]*`[^`]+`/i;
const CI_LINK = /\bhttps:\/\/github\.com\/[\w.-]+\/[\w.-]+\/(?:pull\/\d+|actions\/runs\/\d+|commit\/[0-9a-f]{7,40})/;

/** The first line of an agent's words that carries proof (see above), or `null`. */
export function proofLine(content: string): string | null {
  for (const raw of content.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    if (EXIT_ZERO.test(line) || CI_LINK.test(line) || (SHA.test(line) && COMMIT_CONTEXT.test(line))) return line.slice(0, 200);
  }
  return null;
}

const iso = (s: string | null | undefined): number => (s ? Date.parse(s) : Number.NaN);

/** Did a person write after the card entered review? With no review time, a person speaking after the agent's last word counts. */
export function personSpokeAfterDelivery(thread: readonly ThreadLine[], reviewAt: string | null): boolean {
  const since = iso(reviewAt);
  if (Number.isFinite(since)) return thread.some((c) => c.role === "person" && iso(c.at) >= since);
  const lastAgent = thread.map((c) => c.role).lastIndexOf("agent");
  return thread.some((c, i) => c.role === "person" && i > lastAgent);
}

export function judgeNoCode(input: NoCodeInput): NoCodeDecision {
  const touched = touchesPeopleOrMoney(input);
  if (touched) return { kind: "person", why: `the card's words touch ${touched === "money" ? "money" : "real people"}` };
  if (personSpokeAfterDelivery(input.thread, input.reviewAt)) return { kind: "person", why: "a person wrote on the card after the delivery" };
  if (input.humanAsk.trim()) return { kind: "person", why: "the card carries a question", ask: input.humanAsk.trim() };
  // The last word of the thread, if it is the agent's, being a question to a person: it waits for the answer.
  const lastSpoken = [...input.thread].reverse().find((x) => x.role !== "other");
  if (lastSpoken?.role === "agent" && /```question\b/.test(lastSpoken.content)) {
    const block = /```question\b\s*([\s\S]*?)```/.exec(lastSpoken.content)?.[1]?.trim();
    return { kind: "person", why: "the agent's last word is a question", ...(block ? { ask: block.slice(0, 1500) } : {}) };
  }
  for (const c of [...input.thread].reverse().filter((x) => x.role === "agent").slice(0, 3)) {
    const proof = proofLine(c.content);
    if (proof) return { kind: "close", proof };
  }
  return { kind: "agent", why: "no proof in the agent's words: no commit, link, command output or file reference" };
}
