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
  /** A file, a process or a launchd job the chat waits for. */
  "local",
  /** A scheduled job that comes back to this chat. */
  "job",
  /** What the agent wrote with no reference anybody can check: never settles by itself. */
  "other",
  /** The person's last message got no answer (a turn cut short). */
  "answer",
  /** The last turn failed or was cut half way: whatever the chat said before, its work did not end. */
  "unfinished",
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

/**
 * - `closable`: something proves the work ended (a declaration, a closing
 *   statement, a stated wait that settled) and nothing is pending.
 * - `undeclared`: nothing is pending and nothing says the work ended. The person
 *   may archive the chat; the system neither claims it is done nor acts on it.
 */
export type ClosePhase = "closable" | "waiting" | "undeclared" | "working";

export interface CloseState {
  phase: ClosePhase;
  /** Everything still pending, whatever the phase: a surface lists it only when `waiting`. */
  waits: CloseWait[];
  /** Set only when every wait can move to one other chat. */
  handoff: CloseHandoffOffer | null;
  /**
   * On a closable chat that said so: the turn the install's end-of-work hook asks
   * for is not on record. The automatic archive waits for it; the button does
   * not, it is the person's call.
   */
  followUp?: "missing";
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
  /** A card that carries its own work (column, description, bar): its outcome comes from the card, so an explicit verdict lets the chat go. */
  carriesItself?: boolean;
}

export interface CloseFacts {
  /** A turn is open, or background work, a sub-agent or a command of the chat still runs. */
  working: boolean;
  declaration: CloseDeclaration | null;
  /** Nothing but the end-of-work turn came after the declaration: no word of a person, no news. */
  declarationStands: boolean;
  /** The person wrote after the declaration: a new stretch of the conversation. */
  personWroteSince: boolean;
  /**
   * What the last assistant messages say, with their waits resolved by the
   * reader. `stands`: nothing newer than them but the end-of-work turn.
   * `asks`: they end by asking. `questions`: they ask anything, anywhere.
   */
  text: { verdict: "closable" | "keep-open" | null; stands: boolean; asks: boolean; questions: boolean; waits: CloseWait[] };
  /** The person's last message has no answer. */
  unanswered: boolean;
  /** The last turn failed or stopped half way. */
  cutShort: boolean;
  /** Waits read from the tables: open by definition. */
  pending: readonly PendingFact[];
  /** Keys of the pull requests merged or closed and of the cards done. */
  settled: ReadonlySet<string>;
  /** Keys of the open cards that carry their own work. */
  carried: ReadonlySet<string>;
  now: number;
}

export interface CloseVerdict {
  phase: ClosePhase;
  waits: CloseWait[];
  /** Somebody SAID the chat can go (declaration or words), and nothing newer took it back. */
  explicit: boolean;
  /** The declaration is what says so: closable, or waiting only for carried cards. */
  declared: boolean;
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
 * - A fact in the tables always counts, whatever anybody said; the exceptions are
 *   two kinds of card, which a closing statement outranks: one parked in the
 *   backlog, and one that carries its own work.
 * - A declared wait on a card that carries its own work holds nothing: with no
 *   other declared wait left, the declaration says the chat can go.
 * - Any other declared wait leaves only by settling, never because a recap was written
 *   after it. Once the person has written, a closing statement also ends the
 *   declared waits nobody can check (a person, a moment).
 * - "It can be closed", declared or written, holds only while nothing but the
 *   end-of-work turn follows it, the last turn ended well and no question is left.
 * - With nothing pending and none of that proof the chat is `undeclared`:
 *   silence is not a statement.
 */
export function closeVerdict(facts: CloseFacts): CloseVerdict {
  const { declaration, text } = facts;
  const wrote = text.stands && !text.questions && text.verdict === "closable";
  const checkable = (w: CloseWait) => w.kind === "pr" || w.kind === "card";
  const carried = (w: CloseWait) => w.kind === "card" && facts.carried.has(w.key);
  // Waiting, but only for what comes from a card by itself (the rest is over already).
  const released = declaration?.state === "waiting" && declaration.waits.some(carried)
    && declaration.waits.every((w) => carried(w) || (checkable(w) && isSettled(w, facts)));
  const declared = (declaration?.state === "closable" || released) && facts.declarationStands && !text.questions;
  const said: CloseWait[] = [];
  const stated: CloseWait[] = [];
  if (declaration?.state === "waiting") {
    said.push(...declaration.waits.filter((w) => !carried(w) && (!(facts.personWroteSince && wrote) || checkable(w))));
    if (facts.declarationStands) stated.push(...declaration.waits);
  }
  const keepsOpen = text.verdict === "keep-open" && (!declaration || facts.personWroteSince || declaration.state === "closable");
  if (keepsOpen) {
    said.push(...text.waits);
    if (text.stands) stated.push(...text.waits);
  }
  // While a turn runs, the last message on record is what it is answering.
  if (!facts.working) {
    // Once the person has written back, what is missing is the answer to them.
    if (text.asks && !facts.unanswered) said.push({ key: "question:last-message", kind: "question", label: "" });
    if (facts.unanswered) said.push({ key: "answer", kind: "answer", label: "" });
    else if (facts.cutShort) said.push({ key: "unfinished", kind: "unfinished", label: "" });
  }

  const explicit = (wrote || declared) && !keepsOpen;
  const waits = new Map<string, CloseWait>();
  for (const { parked, carriesItself, ...fact } of facts.pending) if (!((parked || carriesItself) && explicit)) waits.set(fact.key, fact);
  for (const w of said) if (!waits.has(w.key) && !isSettled(w, facts)) waits.set(w.key, w);
  // What the chat said it waited for is over, and it named nothing else. A moment that passed proves nothing was done.
  const waitedThrough = stated.length > 0 && stated.every(checkable) && !text.questions;
  return {
    phase: facts.working ? "working" : waits.size ? "waiting" : explicit || waitedThrough ? "closable" : "undeclared",
    waits: [...waits.values()],
    explicit,
    declared,
  };
}

/** WS `close-state:updated`: the whole verdict of one chat, null when it has none (archived, or run by a card). */
export type WSCloseStateUpdatedMessage = {
  type: "close-state:updated";
  topicId: string;
  state: CloseState | null;
};
