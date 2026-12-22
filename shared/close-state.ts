/**
 * CAN THIS CHAT BE CLOSED, AND IF NOT, WHAT DOES IT WAIT FOR (CHAT-CLOSE-02).
 *
 * One verdict per chat, computed on the server from facts already on record and
 * sent to every window as data. The rule is `closeStateOf` below, pure: facts
 * in, verdict out. `server/close-state/reader.ts` is the only place that knows
 * the tables, and no surface reads the text of a message to decide.
 */

export const CLOSE_WAIT_KINDS = [
  /** A pull request, by repository and number: settles when it is merged or closed. */
  "pr",
  /** A board card: settles when it is done. */
  "card",
  /** A person, declared by the agent: never settles by itself. */
  "person",
  /** A moment: settles when it passes. */
  "time",
  /** A question pinned above the chat, or one the last message asks. */
  "question",
  /** The active goal of the chat. */
  "goal",
  /** A mail the chat waits for. */
  "mail",
  /** A scheduled job that comes back to this chat. */
  "job",
  /** What the agent wrote with no reference anybody can check: never settles by itself. */
  "other",
  /** The person's last message got no answer (a turn cut short). */
  "answer",
] as const;
export type CloseWaitKind = (typeof CLOSE_WAIT_KINDS)[number];

export interface CloseWait {
  /** Same key, same thing waited for: `pr:owner/name#12`, `card:<id>`. */
  key: string;
  kind: CloseWaitKind;
  /** What the person reads: the card title, who is waited for, the reason. Empty when the kind says it all. */
  label: string;
  repo?: string;
  prNumber?: number;
  taskId?: string;
  /** ISO time, on a `time` wait. */
  at?: string;
}

/** Another open chat that already follows everything this one waits for. */
export interface CloseHandoffOffer {
  topicId: string;
  name: string;
}

export type ClosePhase = "closable" | "waiting" | "working";

export interface CloseState {
  phase: ClosePhase;
  /** Everything still pending, whatever the phase: a surface lists it only when `waiting`. */
  waits: CloseWait[];
  /** Set only when every wait can move to one other chat. */
  handoff: CloseHandoffOffer | null;
  /**
   * On a closable chat that said so: the turn the install's `turn-end` hook asks
   * for at the end of the work failed, or is not on record. The automatic archive
   * waits for it; the button does not, it is the person's call.
   */
  followUp?: "failed" | "missing";
}

/** What the agent declared at the end of its work, as stored. */
export interface CloseDeclaration {
  state: "closable" | "waiting";
  reason: string;
  waits: CloseWait[];
  declaredAt: string;
}

/** A wait read from a table, and whether a plain "it can be closed" outranks it. */
export interface PendingFact extends CloseWait {
  /** A card parked in the backlog: nobody works on it, so an explicit verdict lets the chat go without it. */
  parked?: boolean;
}

export interface CloseFacts {
  /** A turn is open, or background work, a sub-agent or a command of the chat still runs. */
  working: boolean;
  declaration: CloseDeclaration | null;
  /** The person wrote after the declaration: a new stretch of the conversation. */
  personWroteSince: boolean;
  /** What the last assistant message says, with its waits already resolved by the reader. */
  text: { verdict: "closable" | "keep-open" | null; asks: boolean; waits: CloseWait[] };
  /** The person's last message has no answer. */
  unanswered: boolean;
  /** Waits read from the tables: open by definition. */
  pending: readonly PendingFact[];
  /** Keys of the pull requests merged or closed and of the cards done. */
  settled: ReadonlySet<string>;
  now: number;
}

export interface CloseVerdict {
  phase: ClosePhase;
  waits: CloseWait[];
  /** Somebody SAID the chat can go (declaration or words), and nothing newer took it back. */
  explicit: boolean;
}

export const prWaitKey = (repo: string, prNumber: number): string => `pr:${repo.toLowerCase()}#${prNumber}`;
export const cardWaitKey = (taskId: string): string => `card:${taskId}`;

/** Does this wait end by itself, and has it? A person or a plain reason never does. */
export function isSettled(wait: CloseWait, facts: Pick<CloseFacts, "settled" | "now">): boolean {
  if (wait.kind === "pr" || wait.kind === "card") return facts.settled.has(wait.key);
  if (wait.kind === "time") return wait.at !== undefined && Date.parse(wait.at) <= facts.now;
  return false;
}

/**
 * The verdict of one chat.
 *
 * - A fact in the tables always counts, whatever anybody said; the one exception
 *   is a card parked in the backlog, which an explicit verdict outranks.
 * - A declaration stands until the next one. What it waits for leaves only by
 *   settling, never because a recap was written after it.
 * - The words count when there is no declaration, when the person wrote after it,
 *   or when they say to keep open a chat declared closable (the cautious one wins).
 *   A closing statement written after the person's reply also ends the declared
 *   waits nobody can check (a person, a moment), not a pull request or a card.
 * - With no verdict and nothing pending the chat is closable: it is a proposal.
 */
export function closeVerdict(facts: CloseFacts): CloseVerdict {
  const { declaration, personWroteSince, text } = facts;
  const wordsCount = !declaration || personWroteSince;
  const saidClosable = wordsCount ? text.verdict === "closable" : declaration.state === "closable";
  const said: CloseWait[] = [];
  if (declaration?.state === "waiting") {
    const uncheckableEnded = personWroteSince && text.verdict === "closable";
    said.push(...declaration.waits.filter((w) => !uncheckableEnded || w.kind === "pr" || w.kind === "card"));
  }
  const keepsOpen = text.verdict === "keep-open" && (wordsCount || declaration.state === "closable");
  if (keepsOpen) said.push(...text.waits);
  // While a turn runs, the last message on record is what it is answering.
  if (text.asks && !facts.working) said.push({ key: "question:last-message", kind: "question", label: "" });
  if (facts.unanswered && !facts.working) said.push({ key: "answer", kind: "answer", label: "" });

  const waits = new Map<string, CloseWait>();
  for (const { parked, ...fact } of facts.pending) if (!(parked && saidClosable)) waits.set(fact.key, fact);
  for (const w of said) if (!waits.has(w.key) && !isSettled(w, facts)) waits.set(w.key, w);
  return {
    phase: facts.working ? "working" : waits.size ? "waiting" : "closable",
    waits: [...waits.values()],
    explicit: saidClosable && !keepsOpen,
  };
}

/** WS `close-state:updated`: the whole verdict of one chat, null when it has none (archived, or run by a card). */
export type WSCloseStateUpdatedMessage = {
  type: "close-state:updated";
  topicId: string;
  state: CloseState | null;
};
