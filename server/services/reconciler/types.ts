/**
 * The reconciler's declared inputs and outputs (KANBAN-RECON-01, 02).
 *
 * This folder is meant to be lifted out into a separate service: it imports
 * nothing from chat, routes or the dispatcher. What it reads comes in as
 * `CardFacts`, what it does goes out through `EffectPort`, what it remembers
 * lives in its own `reconciler_*` tables.
 */

import type { StepOwners } from "../../../shared/step-owners";

/** A fact read from the outside world, or "could not tell" with the reason. */
export type Fact<T> = { known: true; value: T } | { known: false; why: string };

export const known = <T>(value: T): Fact<T> => ({ known: true, value });
export const unknown = <T = never>(why: string): Fact<T> => ({ known: false, why });

export type Step =
  | "start_agent"
  | "measure_checks"
  | "review"
  | "bounce"
  | "rerun_ci"
  | "rebase_base"
  | "merge"
  | "close";

export type ChecksFact = {
  state: "unmeasured" | "running" | "pass" | "fail" | "fail_infra";
  /** The commit the verdict (or the running measure) is about. */
  commit: string | null;
  /** CI run attempt on that commit: the round number of a CI rerun. */
  attempt: number;
  /** Set when this verdict is read from the pull request's CI: the commit those runs are about. */
  head?: string;
  /** When the failed run ended, epoch ms. */
  failedAt?: number | null;
  /** What broke, when it was the machine. */
  why?: string;
};

/** What closes a delivery that carries no commit, or why it is not closed. */
export type NoCodeFact = { verdict: "close" | "wait" | "person"; why: string };

/** An open pull request no card of the board carries, ready to be merged. */
export interface ReadyPull {
  number: number;
  title: string;
  url: string;
  /** Who looks at it: a login. */
  owner: string;
  next: "review" | "merge" | "fix_review";
}

export type ReviewFact = { state: "none" | "running" | "pass" | "reject"; commit: string | null };

/** The pull request CI of the delivered commit, as an automatic reviewer about to start sees it. */
export type ReviewCi =
  /** Green, no CI in the repository, or a state another step owns (conflict, merged): the reviewer starts. */
  | { kind: "go"; conflict?: true; /** The unit suite ran green on the delivered commit. */ unitRan?: true }
  /** No open pull request, or GitHub did not answer: the reviewer starts as before, and the card says so. */
  | { kind: "unread" }
  | { kind: "red"; name: string }
  | { kind: "waiting"; why: string }
  | { kind: "expired"; why: string };

export interface CardFacts {
  cardId: string;
  projectId: string;
  status: "backlog" | "todo" | "in_progress" | "review" | "done";
  archived: boolean;
  /** Work round: how many times the card has been handed to an agent. */
  round: number;
  /** The delivered commit; null before the first delivery or for a delivery without code. */
  commit: string | null;
  holds: {
    /** A person took the card ("I'll take it"): nothing is done on it. */
    taken: boolean;
    /** A question only a person can answer. */
    question: string | null;
    /** The bounce cap left the card to a person. */
    bounceCap: boolean;
    /** Declared wait, epoch ms. */
    deferredUntil: number | null;
    /** Waiting on another card. */
    blocked: boolean;
    openSteps: boolean;
    /** In progress with no turn on purpose (delivered, on a node, queued for a seat): why. Never restarted. */
    handedOver?: string | null;
  };
  policy: {
    /** Who does each step on this card (KANBAN-RECON-03), read again at every pass. */
    owners: StepOwners;
    dispatchOn: boolean;
    checksDeclared: boolean;
    reviewRequired: boolean;
    /** The merge needs no further yes: a person asked for it, or the card may land alone. */
    mergeApproved: boolean;
    /** A land decision is written on the card: the reconciler may queue it again. */
    landRequested?: boolean;
  };
  turn: Fact<"live" | "none">;
  /** `block` = why no new agent can start now (memory floor, no seat), or null. */
  machine: Fact<{ block: string | null }>;
  quota: Fact<{ spentUntil: number | null }>;
  /** `outside` = a commit of the delivered branch that is not on main, or null. */
  branch: Fact<{ exists: boolean; onMain: boolean; outside?: string | null }>;
  /** `merged` means a merged pull request that carries the delivered commit. */
  pr: Fact<{ state: "none" | "open" | "merged" | "closed"; conflicting: boolean; behind: boolean }>;
  checks: Fact<ChecksFact>;
  /** Read for a card in review with no commit. */
  noCode?: Fact<NoCodeFact>;
  review: Fact<ReviewFact>;
  /** The pull request CI, read only while a reviewer is about to start; absent = not asked. */
  reviewCi?: ReviewCi;
  land: Fact<"idle" | "queued">;
  /** The delivered commit still conflicts after the capped rounds (KANBAN-RECON-07). */
  conflictStuck?: boolean;
  /** Why the last land of this card did not reach main, when known. */
  landFailure?: string | null;
}

export type Decision =
  | { kind: "act"; step: Step; commit: string; round: number; reason: string }
  /** `busy` = a step is running right now: the card is not standing still. */
  | { kind: "wait"; reason: string; resumeAt: number; busy?: boolean }
  | { kind: "person"; reason: string; resumeAt: number }
  /** Closed or archived: nothing left to do. */
  | { kind: "none" };

/** The idempotency key of one effect. */
export interface ActionKey {
  cardId: string;
  step: Step;
  commit: string;
  round: number;
}

/**
 * The only way the reconciler changes the world. `perform` REQUESTS the effect
 * and returns as soon as the request is durable on the other side: it must not
 * wait for a check run or a merge to finish, because one pass serves every card.
 */
export interface EffectPort {
  perform(key: ActionKey, reason: string): Promise<void>;
  /** Steps this port does not take stay with the existing automation. Absent = takes all. */
  can?(step: Step, facts: CardFacts): boolean;
  /** Write on the card why it stands still and when it is looked at again. */
  explain?(cardId: string, decision: { kind: "wait" | "person"; reason: string; resumeAt: number }): Promise<void>;
  /** The retry cap is reached: stop every other door from retrying this commit. */
  giveUp?(key: ActionKey, reason: string): Promise<void>;
}

export type ReconcilerMode = "off" | "shadow" | "on";
