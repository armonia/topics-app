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
};

export type ReviewFact = { state: "none" | "running" | "pass" | "reject"; commit: string | null };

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
  };
  policy: {
    /** Who does each step on this card (KANBAN-RECON-03), read again at every pass. */
    owners: StepOwners;
    dispatchOn: boolean;
    checksDeclared: boolean;
    reviewRequired: boolean;
    /** The merge needs no further yes: a person asked for it, or the card may land alone. */
    mergeApproved: boolean;
  };
  turn: Fact<"live" | "none">;
  /** `block` = why no new agent can start now (memory floor, no seat), or null. */
  machine: Fact<{ block: string | null }>;
  quota: Fact<{ spentUntil: number | null }>;
  branch: Fact<{ exists: boolean; onMain: boolean }>;
  /** `merged` means a merged pull request that carries the delivered commit. */
  pr: Fact<{ state: "none" | "open" | "merged" | "closed"; conflicting: boolean; behind: boolean }>;
  checks: Fact<ChecksFact>;
  review: Fact<ReviewFact>;
  land: Fact<"idle" | "queued">;
}

export type Decision =
  | { kind: "act"; step: Step; commit: string; round: number; reason: string }
  | { kind: "wait"; reason: string; resumeAt: number }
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
}

export type ReconcilerMode = "off" | "shadow" | "on";
