/**
 * Who does each step of a card: an AI, a person, or an AI that then asks
 * (KANBAN-RECON-03, 04). Pure and shared: the server gates on it and the client
 * says whose turn it is with the same function.
 */

export const STEPS = ["work", "review", "approval", "conflict"] as const;
export type Step = (typeof STEPS)[number];

export const STEP_OWNERS = ["ai", "person", "ai_ask"] as const;
export type StepOwner = (typeof STEP_OWNERS)[number];

export const isStep = (v: unknown): v is Step => (STEPS as readonly unknown[]).includes(v);
export const isStepOwner = (v: unknown): v is StepOwner => (STEP_OWNERS as readonly unknown[]).includes(v);

/** `auto_merge_intent` is the card's `approval` choice: one stored value, two vocabularies. */
export type AutoMergeIntent = "board" | "yes" | "no" | "ai_ask";
export const AUTO_MERGE_INTENT_VALUES: readonly AutoMergeIntent[] = ["board", "yes", "no", "ai_ask"];

export const approvalOfIntent = (intent: AutoMergeIntent | null | undefined): StepOwner | null =>
  intent === "yes" ? "ai" : intent === "no" ? "person" : intent === "ai_ask" ? "ai_ask" : null;

export const intentOfApproval = (owner: StepOwner | null): AutoMergeIntent =>
  owner === "ai" ? "yes" : owner === "person" ? "no" : owner === "ai_ask" ? "ai_ask" : "board";

export type StepChoices = Partial<Record<Step, StepOwner>>;
export type StepOwners = Record<Step, StepOwner>;

export interface OwnerSources {
  /** The board's own defaults; `approval` only ever holds `ai_ask` here (ai/person is the merge switch). */
  board: StepChoices;
  /** The card's choices for work, review and conflict. */
  card: StepChoices;
  autoMergeIntent: AutoMergeIntent;
  /** The board's "merge on Done" switch. */
  boardAutoMerge: boolean;
}

export function boardDefaultOwners(board: StepChoices, boardAutoMerge: boolean): StepOwners {
  return {
    work: board.work ?? "ai",
    review: board.review ?? "ai",
    approval: board.approval ?? (boardAutoMerge ? "ai" : "person"),
    conflict: board.conflict ?? "ai",
  };
}

/** The card's choice wins over the board's default. */
export function effectiveOwners(s: OwnerSources): StepOwners {
  const base = boardDefaultOwners(s.board, s.boardAutoMerge);
  return {
    work: s.card.work ?? base.work,
    review: s.card.review ?? base.review,
    approval: approvalOfIntent(s.autoMergeIntent) ?? base.approval,
    conflict: s.card.conflict ?? base.conflict,
  };
}

/** A person took the card: no automation touches it until they give it back. */
export interface CardHold {
  by: string;
  /** The words a chat quoted when it took the card on the person's behalf. */
  quote: string | null;
  at: string;
}

/** What a card carries about its owners when it is read. */
export interface CardOwnership {
  board: StepChoices;
  card: StepChoices;
  boardAutoMerge: boolean;
  hold: CardHold | null;
  /** When each step's choice was last changed on this card, and the quote that came with it. */
  changed: Partial<Record<Step, { at: string; quote: string | null }>>;
  /** The commit a person marked as reviewed (`review = person`). */
  reviewOkCommit: string | null;
  /** The delivered commit seen not to merge while the conflict is a person's. */
  conflictCommit: string | null;
  /** The AI was sent to resolve a conflict on this card: with `conflict = ai_ask` a person says yes before it lands. */
  conflictByAi: boolean;
  /** The delivered commit whose conflict the capped rounds did not resolve. */
  conflictStuckCommit?: string | null;
  /** The delivered commit the automatic land left to a person (a reserved class, or not a technical delivery). */
  personLookCommit: string | null;
}

export interface TurnCard {
  status: string;
  autoMergeIntent: AutoMergeIntent;
  deliveryCommit?: string | null;
  checksState?: string | null;
  /** The independent review cleared the delivered commit. */
  reviewCleared: boolean;
  humanAsk?: string | null;
  createdAt?: string | null;
  inProgressAt?: string | null;
  reviewAt?: string | null;
  ownership?: CardOwnership;
}

/** A card nobody chose anything about: the AI works, a person approves (the board's merge switch off). */
export const NO_OWNERSHIP: CardOwnership = { board: {}, card: {}, boardAutoMerge: false, hold: null, changed: {}, reviewOkCommit: null, conflictCommit: null, conflictByAi: false, personLookCommit: null };

export type TurnReason =
  | "taken"
  | "backlog"
  | "queued"
  | "working"
  | "work_then_ask"
  | "work_by_person"
  | "question"
  | "checks"
  | "review_by_ai"
  | "review_by_person"
  | "review_then_ask"
  | "approval_by_person"
  | "approval_after_verdict"
  | "approval_reserved"
  | "merging"
  | "conflict_by_ai"
  | "conflict_by_person"
  | "conflict_then_ask";

export interface Turn {
  who: "ai" | "person";
  step: Step;
  reason: TurnReason;
  since: string | null;
  quote: string | null;
}

export function sameCommitPrefix(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return false;
  const n = Math.min(a.length, b.length);
  return n >= 7 && a.slice(0, n).toLowerCase() === b.slice(0, n).toLowerCase();
}

const latest = (...at: (string | null | undefined)[]): string | null =>
  at.reduce<string | null>((max, v) => (v && (!max || v > max) ? v : max), null);

/**
 * WHY THE LAST WORD ON A CARD'S WORK IS A PERSON'S, or null when it lands by itself. One rule for the drawer's
 * «whose turn» (`turnOf`) and for the mark a card carries before it gets there.
 */
export function yesNeeded(o: StepOwners, conflictByAi: boolean): "approval_by_person" | "approval_after_verdict" | "review_then_ask" | "conflict_then_ask" | null {
  if (o.approval === "person") return "approval_by_person";
  if (o.approval === "ai_ask") return "approval_after_verdict";
  if (o.work === "ai_ask" || o.review === "ai_ask") return "review_then_ask";
  if (o.conflict === "ai_ask" && conflictByAi) return "conflict_then_ask";
  return null;
}

/** How a card will end, before it is there: `alone` it lands with nobody asked, else why a person is. */
export function landingOf(c: Pick<TurnCard, "autoMergeIntent" | "ownership">): "alone" | "taken" | "work_by_person" | "review_by_person" | NonNullable<ReturnType<typeof yesNeeded>> {
  const own = c.ownership ?? NO_OWNERSHIP;
  const o = effectiveOwners({ board: own.board, card: own.card, autoMergeIntent: c.autoMergeIntent, boardAutoMerge: own.boardAutoMerge });
  if (own.hold) return "taken";
  if (o.work === "person") return "work_by_person";
  if (o.review === "person") return "review_by_person";
  return yesNeeded(o, own.conflictByAi) ?? "alone";
}

/** Whose turn it is, for which step, why and since when. `null` on a closed card. */
export function turnOf(c: TurnCard): Turn | null {
  if (c.status === "done") return null;
  const own = c.ownership ?? NO_OWNERSHIP;
  const o = effectiveOwners({ board: own.board, card: own.card, autoMergeIntent: c.autoMergeIntent, boardAutoMerge: own.boardAutoMerge });
  const phaseSince = c.status === "review" ? c.reviewAt : c.status === "in_progress" ? c.inProgressAt : c.createdAt;
  const turn = (who: Turn["who"], step: Step, reason: TurnReason): Turn => {
    const changed = own.changed[step];
    return { who, step, reason, since: latest(phaseSince, changed?.at), quote: changed?.quote ?? null };
  };

  const reviewCleared = c.reviewCleared || sameCommitPrefix(own.reviewOkCommit, c.deliveryCommit);
  const conflicting = sameCommitPrefix(own.conflictCommit, c.deliveryCommit);
  const step: Step = c.status !== "review" ? "work" : conflicting ? "conflict" : reviewCleared ? "approval" : "review";
  if (own.hold) return { who: "person", step, reason: "taken", since: own.hold.at, quote: own.hold.quote };

  if (c.status !== "review") {
    if (o.work === "person") return turn("person", "work", "work_by_person");
    // Parked until a person moves it to todo.
    if (c.status === "backlog") return turn("person", "work", "backlog");
    if (c.status === "in_progress") return turn("ai", "work", o.work === "ai_ask" ? "work_then_ask" : "working");
    return turn("ai", "work", "queued");
  }
  if ((c.humanAsk ?? "").trim()) return turn("person", step, "question");
  if (step === "conflict") return o.conflict === "person" || sameCommitPrefix(own.conflictStuckCommit, c.deliveryCommit) ? turn("person", step, "conflict_by_person") : turn("ai", step, "conflict_by_ai");
  if (c.checksState === "running") return turn("ai", "review", "checks");
  if (o.review === "person" && !sameCommitPrefix(own.reviewOkCommit, c.deliveryCommit)) return turn("person", "review", "review_by_person");
  // The reviewer or the land left this commit to a person: no verdict is coming on its own.
  if (sameCommitPrefix(own.personLookCommit, c.deliveryCommit)) return turn("person", step, "approval_reserved");
  if (step === "review") return turn("ai", "review", "review_by_ai");
  const yes = yesNeeded(o, own.conflictByAi);
  if (yes) return turn("person", yes === "conflict_then_ask" ? "conflict" : "approval", yes);
  return turn("ai", "approval", "merging");
}
