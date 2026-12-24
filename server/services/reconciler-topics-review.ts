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
import { runGit } from "../lib/run-git";
import { SPAWN_TIMEOUT } from "../lib/bounded-spawn";
import { SCHEDULED_REVIEW_PREFIX, scheduledReviewCmd } from "./auto-land";
import { isReconcilerOn } from "./bounce-rounds";
import { SCHEDULED_BOUNCE_NOTE } from "./red-bounce";
import { readWorkflowRules } from "./board-workflow";
import { deliveryDiff, newSenseNonce, senseModelFor } from "./scheduled-review-sense";
import { sightDelegatedNow } from "./visual-ok-gate";
import { isHeld, markPersonLook } from "./step-owners";
import { readE2eScreens } from "./reconciler-topics-e2e-screens";
import { askReviewerModel, mergeBaseOf, openCheckout } from "./reconciler-topics-review-doors";
import { createReviewRuns, type ReviewRuns } from "./reconciler-topics-review-runs";
import { reviewDelivery, type ReviewOutcome, type ReviewerDoors } from "./reconciler-topics-reviewer";
import type { Task, TaskService } from "./tasks";

/** Model calls of the last 24 hours, shared with the scheduled review's own cap. */
const MAX_CALLS_PER_DAY = 200;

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

  const callsToday = (): number =>
    (db.query("SELECT COUNT(*) AS n FROM scheduled_review_judgments WHERE at >= ?").get(Date.now() - 86_400_000) as { n: number } | null)?.n ?? 0;

  function modelFor(t: Task): string {
    let board: string | null = null;
    try { const m = svc.getBoardSettings(t.projectId).dispatchModel; board = m && m !== "auto" ? m : null; } catch { /* the card's own model decides */ }
    const rules = readWorkflowRules(db, t.projectId).reviewerModels;
    return senseModelFor((t as { model?: string | null }).model ?? board, {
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
      ask: (prompt) => {
        db.run("INSERT INTO scheduled_review_judgments (at) VALUES (?)", [Date.now()]);
        return askReviewerModel(prompt, model);
      },
      nonce: newSenseNonce,
    };
  }

  const runs = createReviewRuns({
    db,
    canStart: () => deps.isActive() && !deps.machineBlock() && callsToday() < MAX_CALLS_PER_DAY,
    async review(cardId, commit) {
      const got = svc.get(cardId);
      const t = got?.task;
      if (!t || !isReconcilerOn(db, t.projectId)) return { state: "unmeasured", reason: "the card is gone or its board is off", proofs: [] };
      const model = modelFor(t);
      let doors = deps.doors?.(t, commit);
      if (!doors) {
        const repo = await deps.repoOf(t);
        if (!repo) return { state: "unmeasured", reason: "the card's repository was not found", proofs: [], model };
        doors = realDoors(t, commit, repo, model);
      }
      const outcome = await reviewDelivery({
        title: t.text,
        description: t.description ?? "",
        thread: got.comments.map((c) => `${commentAuthorLabel(c.author).kind}: ${c.content}`).join("\n\n"),
        personPaths: readWorkflowRules(db, t.projectId).personPaths,
        sightDelegated: sightDelegatedNow(svc, t.projectId, t.id),
      }, doors);
      return { ...outcome, model };
    },
    async settle(cardId, commit, outcome) {
      const t = svc.get(cardId)?.task;
      // The card moved on, or a person took it: the verdict stays in the table and touches nothing.
      if (!t || t.status !== "review" || t.deliveryCommit !== commit || isHeld(db, cardId) || outcome.state === "unmeasured") return;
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
  return runs;
}
