/**
 * The reviews the reconciler asked for, one per delivered commit, all of them in
 * the database (`card_reviews`). The primary key is the claim: two requests on
 * the same head start one reviewer. A run a restart cut is found by its owner
 * and queued again.
 */
import { randomUUID } from "node:crypto";
import type { Database } from "bun:sqlite";
import type { ReviewFact } from "./reconciler/types";
import type { ReviewOutcome } from "./reconciler-topics-reviewer";

export const MAX_RUNNING_REVIEWS = 2;

export interface ReviewRow { cardId: string; commit: string; state: "queued" | "running" | ReviewOutcome["state"]; reason: string | null }

export function createReviewRuns(deps: {
  db: Database;
  /** May a review start now (memory, daily cap, primary server)? */
  canStart(): boolean;
  /** Is the model quota spent now? A run that failed on it is not an attempt: it waits in the queue. */
  quotaSpent?(): boolean;
  review(cardId: string, commit: string): Promise<ReviewOutcome & { model?: string }>;
  /** Write the verdict on the card; the row is already stored. */
  settle(cardId: string, commit: string, outcome: ReviewOutcome): Promise<void>;
  log?: (line: string) => void;
}) {
  const { db } = deps;
  /** This process: a row that runs under another one was cut by a restart. */
  const owner = randomUUID();
  const running = new Set<Promise<void>>();
  const stamp = () => new Date().toISOString();

  const row = (cardId: string, commit: string): ReviewRow | null =>
    db.query("SELECT card_id AS cardId, commit_sha AS \"commit\", state, reason FROM card_reviews WHERE card_id = ? AND commit_sha = ?").get(cardId, commit) as ReviewRow | null;

  async function run(cardId: string, commit: string): Promise<void> {
    let outcome: ReviewOutcome & { model?: string };
    try { outcome = await deps.review(cardId, commit); }
    catch (err) { outcome = { state: "unmeasured", reason: err instanceof Error ? err.message : String(err), proofs: [] }; }
    if (outcome.state === "unmeasured" && deps.quotaSpent?.()) {
      db.run("UPDATE card_reviews SET state = 'queued', owner = NULL, updated_at = ? WHERE card_id = ? AND commit_sha = ?", [stamp(), cardId, commit]);
      return;
    }
    db.run("UPDATE card_reviews SET state = ?, reason = ?, object = ?, proofs = ?, model = ?, updated_at = ? WHERE card_id = ? AND commit_sha = ?",
      [outcome.state, outcome.reason, outcome.object ?? null, JSON.stringify(outcome.proofs), outcome.model ?? null, stamp(), cardId, commit]);
    try { await deps.settle(cardId, commit, outcome); }
    catch (err) { deps.log?.(`[review] ${cardId.slice(0, 8)}: verdict not written on the card: ${String(err)}`); }
  }

  /** Starts what is queued, as far as there is room. */
  function pump(): void {
    db.run("UPDATE card_reviews SET state = 'queued', owner = NULL WHERE state = 'running' AND owner IS NOT ?", [owner]);
    while (running.size < MAX_RUNNING_REVIEWS && deps.canStart()) {
      const next = db.query("SELECT card_id AS cardId, commit_sha AS \"commit\" FROM card_reviews WHERE state = 'queued' ORDER BY created_at LIMIT 1").get() as { cardId: string; commit: string } | null;
      if (!next) return;
      const claimed = db.run("UPDATE card_reviews SET state = 'running', owner = ?, updated_at = ? WHERE card_id = ? AND commit_sha = ? AND state = 'queued'",
        [owner, stamp(), next.cardId, next.commit]).changes > 0;
      if (!claimed) return;
      const job: Promise<void> = run(next.cardId, next.commit).finally(() => { running.delete(job); pump(); });
      running.add(job);
    }
  }

  return {
    row,
    pump,
    /** Ask for the review of a commit. A commit already reviewed or waiting is left as it is. */
    request(cardId: string, commit: string): void {
      const at = stamp();
      db.run(
        `INSERT INTO card_reviews (card_id, commit_sha, state, created_at, updated_at) VALUES (?, ?, 'queued', ?, ?)
         ON CONFLICT(card_id, commit_sha) DO UPDATE SET state = 'queued', owner = NULL, updated_at = excluded.updated_at WHERE card_reviews.state = 'unmeasured'`,
        [cardId, commit, at, at],
      );
      pump();
    },
    /** What the reconciler reads; `null` = no reviewer has spoken or is speaking. */
    fact(cardId: string, commit: string): ReviewFact | null {
      const r = row(cardId, commit);
      if (!r) return null;
      if (r.state === "queued" || r.state === "running") return { state: "running", commit };
      return r.state === "pass" || r.state === "reject" ? { state: r.state, commit } : null;
    },
    /** Why the reviewer left this commit to a person, or `null`. */
    hold(cardId: string, commit: string): string | null {
      const r = row(cardId, commit);
      return r?.state === "person" ? r.reason : null;
    },
    /** For tests: the runs in flight. */
    idle: async (): Promise<void> => { while (running.size) await Promise.all(running); },
  };
}

export type ReviewRuns = ReturnType<typeof createReviewRuns>;
