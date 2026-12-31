/**
 * The Topics side of the reconciler's reviewer (KANBAN-RECON-05): the card into
 * the reviewer's request, and its verdict back onto the card. A clearing verdict
 * is the row of the bar the automatic land already reads, so the land keeps all
 * of its gates: a card marked "no", a person's approval, a person's word.
 */
import type { Database } from "bun:sqlite";
import { commentAuthorLabel } from "../../shared/comment-author";
import type { CheckRun } from "../../shared/board";
import { newestClaudeId } from "../providers/native/model-catalog";
import { BOARD_HOLD_KEY, providerHold } from "../lib/provider-hold";
import { runGit } from "../../scripts/lib/git/run-git";
import { SPAWN_TIMEOUT } from "../../scripts/lib/git/bounded-spawn";
import { personSpokeSinceReview, SCHEDULED_REVIEW_PREFIX, scheduledReviewCmd } from "./auto-land";
import { authorModel, isReconcilerOn } from "./bounce-rounds";
import { SCHEDULED_BOUNCE_NOTE } from "./red-bounce";
import { readWorkflowRules } from "./board-workflow";
import { deliveryDiff, newSenseNonce, senseModelFor } from "./scheduled-review-sense";
import { cardWorkDirs } from "./card-work-dirs";
import { judgedWithNothingToLand, sightDelegatedNow } from "./visual-ok-gate";
import { isHeld, markPersonLook } from "./step-owners";
import { readE2eScreens } from "./reconciler-topics-e2e-screens";
import { askReviewerModel, mergeBaseOf, openCheckout } from "./reconciler-topics-review-doors";
import { createReviewRuns, type ReviewRuns } from "./reconciler-topics-review-runs";
import { reviewDelivery, type ReviewOutcome, type ReviewerDoors } from "./reconciler-topics-reviewer";
import type { Task, TaskService } from "./tasks";

/** Reviews of the last 24 hours, counted with the scheduled review's judgments and capped like them. */
const MAX_REVIEWS_PER_DAY = 60;

export interface TopicsReviewDeps {
  db: Database;
  svc: TaskService;
  repoOf(task: Task): Promise<string | null>;
  run(argv: string[], cwd: string): Promise<{ code: number; out: string; err: string }>;
  isActive(): boolean;
  /** Why the machine has no room now, or nothing. */
  machineBlock(): string | null | undefined;
  /** Send the card back to its author with the finding. */
  bounce(projectId: string, taskId: string, why: string): boolean;
  /** Offer the card to the automatic land's own verdict. */
  tryLand(projectId: string, taskId: string): Promise<unknown>;
  changed(taskId: string): void;
  /** Is the delivery already inside main (another pull request brought it)? */
  alreadyInMain?(taskId: string): Promise<boolean>;
  /** Test doors. */
  doors?: (task: Task, commit: string) => ReviewerDoors;
}

/** What the author reads when the reviewer rejects. */
export const rejectionMessage = (commit: string, reason: string): string =>
  `${SCHEDULED_BOUNCE_NOTE}. The reviewer rejected \`${commit.slice(0, 8)}\`: ${reason}\n\nFix it on your branch, commit and put the card back in review.`;

function verdictNote(commit: string, o: ReviewOutcome, model: string | undefined): string {
  const word = { pass: "clear", reject: "rejected", person: "left to a person", unmeasured: "not measured" }[o.state];
  const proofs = o.proofs.map((p) => `- \`${p.command}\` -> exit ${p.exit}${p.at === "base" ? " (base, without the change)" : ""}`);
  return [`Review of \`${commit.slice(0, 8)}\`${model ? ` by ${model}` : ""}: ${word}. ${o.reason}`, ...(proofs.length ? ["Run:", ...proofs] : [])].join("\n");
}

export function createTopicsReview(deps: TopicsReviewDeps): ReviewRuns {
  const { db, svc } = deps;

  const reviewsToday = (): number =>
    (db.query("SELECT COUNT(*) AS n FROM scheduled_review_judgments WHERE at >= ?").get(Date.now() - 86_400_000) as { n: number } | null)?.n ?? 0;

  const quotaSpent = (): boolean => !!(providerHold() ?? providerHold(Date.now(), BOARD_HOLD_KEY));

  /**
   * Why a verdict on this commit is not wanted any more, or `null`. Asked before every model call and
   * before every effect: a verdict that comes late must not go over a person.
   */
  function outdated(cardId: string, commit: string): string | null {
    const got = svc.get(cardId);
    const t = got?.task;
    if (!t) return "the card is gone";
    if (!isReconcilerOn(db, t.projectId)) return "the board's reconciler is off";
    if (t.status !== "review" || t.deliveryCommit !== commit) return "the card moved on";
    if (isHeld(db, cardId)) return "a person took the card";
    if (t.landIntent === "human") return "a person asked for the merge";
    if (personSpokeSinceReview(t.reviewAt ?? null, got.comments)) return "a person wrote on the card";
    return null;
  }

  function modelFor(t: Task): string {
    const rules = readWorkflowRules(db, t.projectId).reviewerModels;
    return senseModelFor(authorModel(db, t.id), {
      primary: rules?.primary || newestClaudeId("sonnet"),
      fallback: rules?.fallback || newestClaudeId("opus"),
    });
  }

  function realDoors(t: Task, commit: string, repo: string, model: string): ReviewerDoors {
    return {
      async files() {
        const base = await mergeBaseOf(repo, commit);
        if (!base) return null;
        const r = await runGit(repo, ["diff", "--name-only", `${base}..${commit}`], { timeoutMs: SPAWN_TIMEOUT.long });
        return r.code === 0 ? r.stdout.split("\n").filter(Boolean) : null;
      },
      diff: () => deliveryDiff(repo, commit),
      screens: () => readE2eScreens(repo, commit, deps.run),
      checkout: () => openCheckout(repo, t.id, commit),
      ask: (prompt) => askReviewerModel(prompt, model),
      nonce: newSenseNonce,
    };
  }

  const inner = createReviewRuns({
    db,
    canStart: () => deps.isActive() && !deps.machineBlock() && !quotaSpent() && reviewsToday() < MAX_REVIEWS_PER_DAY,
    quotaSpent,
    async review(cardId, commit) {
      const before = outdated(cardId, commit);
      if (before) return { state: "unmeasured", reason: before, proofs: [] };
      const got = svc.get(cardId)!;
      const t = got.task;
      const model = modelFor(t);
      let doors = deps.doors?.(t, commit);
      if (!doors) {
        const repo = await deps.repoOf(t);
        if (!repo) return { state: "unmeasured", reason: "the card's repository was not found", proofs: [], model };
        doors = realDoors(t, commit, repo, model);
      }
      const ask = doors.ask;
      let counted = false;
      doors = {
        ...doors,
        ask: async (prompt) => {
          if (outdated(cardId, commit)) return null;
          if (!counted) db.run("INSERT INTO scheduled_review_judgments (at) VALUES (?)", [Date.now()]);
          counted = true;
          return ask(prompt);
        },
      };
      const outcome = await reviewDelivery({
        title: t.text,
        description: t.description ?? "",
        workDirs: cardWorkDirs(t.description),
        thread: got.comments.map((c) => `${commentAuthorLabel(c.author).kind}: ${c.content}`).join("\n\n"),
        personPaths: readWorkflowRules(db, t.projectId).personPaths,
        sightDelegated: sightDelegatedNow(svc, t.projectId, t.id),
      }, doors);
      const after = outdated(cardId, commit);
      return after ? { state: "unmeasured", reason: after, proofs: outcome.proofs, model } : { ...outcome, model };
    },
    async settle(cardId, commit, outcome) {
      if (outcome.state === "unmeasured") return;
      // Already in main through another pull request: the next pass closes it, nothing sends it back.
      if (outcome.state === "reject" && await deps.alreadyInMain?.(cardId)) return;
      // Outdated: the verdict stays in the table and touches nothing.
      if (outdated(cardId, commit)) return;
      const t = svc.get(cardId)!.task;
      const model = (db.query("SELECT model FROM card_reviews WHERE card_id = ? AND commit_sha = ?").get(cardId, commit) as { model: string | null } | null)?.model ?? undefined;
      if (outcome.state !== "person") {
        const row: CheckRun = { name: "Review", cmd: scheduledReviewCmd(commit), ok: outcome.state === "pass", code: outcome.state === "pass" ? 0 : 1, ms: 0, timedOut: false, tail: outcome.reason.slice(0, 400) };
        const rows = [...(t.checks ?? []).filter((r) => !r.cmd.startsWith(SCHEDULED_REVIEW_PREFIX)), row];
        svc.recordChecks({ taskId: cardId, state: t.checksState, commit: t.checksCommit, runs: rows });
      } else markPersonLook(db, cardId, commit);
      svc.addComment({ taskId: cardId, author: "system", kind: "service", content: verdictNote(commit, outcome, model) });
      deps.changed(cardId);
      if (outcome.state === "reject") deps.bounce(t.projectId, cardId, rejectionMessage(commit, outcome.reason));
      if (outcome.state === "pass") await deps.tryLand(t.projectId, cardId);
    },
    log: (line) => console.warn(line),
  });
  return {
    ...inner,
    // A commit a reviewer already judged, whose land found nothing to merge, gets no second review.
    request(cardId, commit) {
      const got = svc.get(cardId);
      if (got && got.task.deliveryCommit === commit && judgedWithNothingToLand(got)) return;
      inner.request(cardId, commit);
    },
  };
}
