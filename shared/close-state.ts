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
  /** The chat that runs this one, its name as the label: a sub-agent declared a person and asked them nothing. */
  "parent",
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
  /** The cards it opened and left to the board, by id: it declared it can be closed after opening them. */
  handedCards?: string[];
  /**
   * On a closable chat: the cards among `handedCards` that still need it (no
   * description or bar, or a failed launch). The automatic archive waits for
   * them; the button does not.
   */
  keptBy?: CloseWait[];
}

/** WS `close-state:updated`: the whole verdict of one chat, null when it has none (archived, or run by a card). */
export type WSCloseStateUpdatedMessage = {
  type: "close-state:updated";
  topicId: string;
  state: CloseState | null;
};
