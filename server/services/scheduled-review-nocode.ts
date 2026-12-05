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
  /** Stays with a person: the words touch money or real people, a person spoke, or a question is open. */
  | { kind: "person"; why: string }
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

/** Does the card's own text touch money or real people? Title, description and the open question are read. */
export function touchesPeopleOrMoney(input: Pick<NoCodeInput, "title" | "description" | "humanAsk">): string | null {
  const text = `${input.title}\n${input.description}\n${input.humanAsk}`;
  if (MONEY_WORDS.test(text)) return "money";
  if (PEOPLE_WORDS.test(text)) return "people";
  return null;
}

const SHA = /\b[0-9a-f]{7,40}\b/;
const PROOF_SHAPES: readonly RegExp[] = [
  /\bhttps?:\/\/\S+/,
  /\bexit(?: code)?\s*[:=]?\s*0\b/i,
  /\b(?:PR|pull request)\s*#?\d+\b/i,
  /\b[\w./-]+\.(?:ts|tsx|js|md|json|sql|sh|py|rs|yml|yaml):\d+\b/,
];

/** The first line of an agent's words that carries evidence (a sha, a link, command output, a PR, a file and line), or `null`. */
export function proofLine(content: string): string | null {
  for (const raw of content.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const sha = SHA.exec(line);
    if ((sha && /\d/.test(sha[0])) || PROOF_SHAPES.some((re) => re.test(line))) return line.slice(0, 200);
  }
  // A fenced block of command output is proof; a ```question block is the agent asking, never proof.
  return /```(?!question\b)\w*\n/.test(content) ? "output in the thread" : null;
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
  if (input.humanAsk.trim()) return { kind: "person", why: "the card carries a question" };
  // The last word of the thread, if it is the agent's, being a question to a person: it waits for the answer.
  const lastSpoken = [...input.thread].reverse().find((x) => x.role !== "other");
  if (lastSpoken?.role === "agent" && /```question\b/.test(lastSpoken.content)) return { kind: "person", why: "the agent's last word is a question" };
  for (const c of [...input.thread].reverse().filter((x) => x.role === "agent").slice(0, 3)) {
    const proof = proofLine(c.content);
    if (proof) return { kind: "close", proof };
  }
  return { kind: "agent", why: "no proof in the agent's words: no commit, link, command output or file reference" };
}
