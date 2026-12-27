/**
 * The Topics side of the reconciler's inputs: card rows, git and GitHub turned
 * into `CardFacts`. READ ONLY, and with no dependency on chat. What cannot be
 * read is said so (`unknown`), never guessed.
 */
import { agentAskInThread, askNeedsPerson } from "../../shared/workflow";
import { personSpokeSinceReview, scheduledReviewCmd, SCHEDULED_REVIEW_PREFIX } from "./auto-land";
import { isHeldByBounceCap } from "./tasks/review-bounce";
import { effectiveOwners } from "../../shared/step-owners";
import { sameCommit } from "./reconciler/decide";
import { readNoCode } from "./reconciler-topics-nocode";
import { readReviewCi, type ReviewCi } from "./review-ci-gate";
import { createOpenPulls } from "./reconciler-topics-pulls";
import type { MachineRed } from "./reconciler-topics-ci";
import { known, unknown, type CardFacts, type ChecksFact, type Fact, type ReviewFact } from "./reconciler/types";
import type { FactsPort } from "./reconciler/pass";
import type { Task, TaskService } from "./tasks";

export interface TopicsFactsDeps {
  svc: Pick<TaskService, "get" | "list" | "getBoardSettings">;
  /** Does the board run the scheduled reviewer on deliveries? */
  reviewRequired(projectId: string): boolean;
  /** An agent turn or a check round is running on the card; null = cannot tell. */
  turnAlive(taskId: string): boolean | null;
  /** Why no new agent can start now; undefined = the gauge is not there to ask. */
  machineBlock(): string | null | undefined;
  quotaSpentUntil(): number | null;
  landPending(taskId: string): boolean;
  repoOf(task: Task): Promise<string | null>;
  branchExists(repoPath: string, branch: string): Promise<boolean | null>;
  onMain(repoPath: string, commit: string): Promise<boolean | null>;
  /** Main already holds what the commit brings, though not the commit itself. Absent = not asked. */
  carried?(repoPath: string, commit: string, branch: string): Promise<boolean>;
  /** A commit of the delivered branch that is not on main; null = none, undefined = cannot tell. */
  outsideMain(repoPath: string, branch: string, commit: string | null): Promise<string | null | undefined>;
  /** The CI of a pull request head, read for a red of the machine. Absent = not read. */
  machineRed?(repoPath: string, head: string): Promise<MachineRed>;
  /** The checkout of a board: where its open pull requests are listed. Absent = not listed. */
  boardRepo?(projectId: string): string | null | undefined;
  /** Why the last land of the card did not reach main. */
  landFailure?(taskId: string): string | null;
  /** The reconciler's own reviewer: what it said on a commit, and why it left one to a person. */
  reviews?: { fact(taskId: string, commit: string): ReviewFact | null; hold(taskId: string, commit: string): string | null };
  now?: () => number;
  /** A read-only git or gh command. */
  run(argv: string[], cwd: string): Promise<{ code: number; out: string; err: string }>;
}

type Pr = { state?: string; mergeable?: string; mergeStateStatus?: string; headRefOid?: string };

const NOT_READ = "not read for a card in this state";

async function attempt<T>(read: () => Promise<Fact<T>>): Promise<Fact<T>> {
  try { return await read(); }
  catch (err) { return unknown(err instanceof Error ? err.message : String(err)); }
}

function checksOf(t: Task): ChecksFact {
  if (t.checksState === "running") return { state: "running", commit: t.deliveryCommit, attempt: 0 };
  if (t.checksState !== "pass" && t.checksState !== "fail") return { state: "unmeasured", commit: t.checksCommit, attempt: 0 };
  // The reviewer writes its verdict as a row of the bar: it is read as the review, not as a check.
  const red = (t.checks ?? []).filter((c) => !c.ok && !(c.cmd ?? "").startsWith(SCHEDULED_REVIEW_PREFIX));
  const state = t.checksState === "pass" || ((t.checks ?? []).length > 0 && red.length === 0)
    ? "pass"
    : red.length > 0 && red.every((c) => c.notMeasured) ? "fail_infra" : "fail";
  return { state, commit: t.checksCommit, attempt: 0 };
}

function reviewOf(t: Task): ReviewFact {
  if (!t.deliveryCommit) return { state: "none", commit: null };
  const row = (t.checks ?? []).find((c) => c.cmd === scheduledReviewCmd(t.deliveryCommit!));
  return row ? { state: row.ok ? "pass" : "reject", commit: t.deliveryCommit } : { state: "none", commit: null };
}

export function createTopicsFacts(deps: TopicsFactsDeps): FactsPort {
  async function prOf(repo: string, branch: string, commit: string): Promise<CardFacts["pr"]> {
    const none = known({ state: "none" as const, conflicting: false, behind: false });
    const origin = await deps.run(["git", "remote", "get-url", "origin"], repo);
    // No origin, or not on GitHub: there is no pull request to ask about.
    if (origin.code !== 0) return /no such remote/i.test(origin.err) ? none : unknown("git did not say where origin is");
    if (!/github\.com/i.test(origin.out)) return none;
    const r = await deps.run(["gh", "pr", "list", "--head", branch, "--state", "all", "--json", "state,mergeable,mergeStateStatus,headRefOid", "--limit", "10"], repo);
    if (r.code !== 0) return unknown("GitHub did not answer");
    const pulls = JSON.parse(r.out) as Pr[];
    if (pulls.some((p) => p.state === "MERGED" && sameCommit(p.headRefOid, commit))) return known({ state: "merged", conflicting: false, behind: false });
    const open = pulls.find((p) => p.state === "OPEN");
    if (open) {
      if (open.mergeable === "UNKNOWN") return unknown("GitHub is still computing whether the pull request merges");
      return known({ state: "open", conflicting: open.mergeable === "CONFLICTING", behind: open.mergeStateStatus === "BEHIND", head: open.headRefOid });
    }
    return pulls.some((p) => p.state === "CLOSED") ? known({ state: "closed", conflicting: false, behind: false }) : none;
  }

  /** The card's own bar, unless the pull request's CI is red for the machine or running again. */
  async function checksFact(t: Task, pr: CardFacts["pr"]): Promise<CardFacts["checks"]> {
    const own = checksOf(t);
    const head = pr.known && pr.value.state === "open" ? (pr.value as { head?: string }).head : undefined;
    if (!deps.machineRed || !head || !t.deliveryCommit || own.state === "fail" || own.state === "running") return known(own);
    return attempt(async () => {
      const repo = await deps.repoOf(t);
      if (!repo) return known(own);
      const red = await deps.machineRed!(repo, head);
      if (red.kind === "none" || (red.kind === "running" && red.reruns === 0)) return known(own);
      const ci = { commit: t.deliveryCommit, attempt: red.reruns, head };
      return known<ChecksFact>(red.kind === "running"
        ? { ...ci, state: "running" }
        : { ...ci, state: "fail_infra", failedAt: red.failedAt, why: red.why });
    });
  }

  async function repoFacts(t: Task): Promise<Pick<CardFacts, "branch" | "pr">> {
    const commit = t.deliveryCommit;
    if (t.status !== "review" || !commit) return { branch: unknown(NOT_READ), pr: unknown(NOT_READ) };
    let repo: string | null = null;
    let why = "the card's repository was not found";
    try { repo = await deps.repoOf(t); } catch (err) { why = err instanceof Error ? err.message : String(err); }
    if (!repo || !t.deliveryBranch) return { branch: unknown(why), pr: unknown(why) };
    const at = repo;
    const name = t.deliveryBranch;
    const pr = await attempt(() => prOf(at, name, commit));
    const branch = await attempt<{ exists: boolean; onMain: boolean; outside: string | null }>(async () => {
      const [exists, ancestor] = [await deps.branchExists(at, name), await deps.onMain(at, commit)];
      if (exists === null || ancestor === null) return unknown("git did not answer about the branch");
      const onMain = ancestor || (!!deps.carried && await deps.carried(at, commit, name));
      // Only a card that looks landed can be closed: ask about the rest of its branch.
      if (!onMain && !(pr.known && pr.value.state === "merged")) return known({ exists, onMain, outside: null });
      const outside = await deps.outsideMain(at, name, commit);
      if (outside === undefined) return unknown("cannot tell whether the whole branch is on main");
      return known({ exists, onMain, outside });
    });
    return { branch, pr };
  }

  const openPulls = deps.boardRepo
    ? createOpenPulls({ svc: deps.svc, repoPath: deps.boardRepo, run: deps.run })
    : undefined;

  /** A row of the bar first; else the reconciler's reviewer, running or done. */
  function ownReview(t: Task): ReviewFact {
    const row = reviewOf(t);
    return row.state === "none" && t.deliveryCommit ? deps.reviews?.fact(t.id, t.deliveryCommit) ?? row : row;
  }

  return {
    openPulls,

    openCards(projectId) {
      // Open columns only: the closed cards of a board only grow, and none has a next step.
      return (["backlog", "todo", "in_progress", "review"] as const)
        .flatMap((status) => deps.svc.list({ scope: "project", projectId, rootsOnly: true, status }))
        .map((t) => t.id);
    },

    async read(cardId) {
      const got = deps.svc.get(cardId);
      if (!got) return null;
      const t = got.task;
      const thread = got.comments;
      const settings = deps.svc.getBoardSettings(t.projectId);
      const labels = t.labels.map((l) => l.label);
      const review = t.status === "review";

      let question: string | null = null;
      if (askNeedsPerson(t.humanAsk ?? "", t.humanAskClass)) question = t.humanAsk!;
      else if (!review && t.dispatchState === "failed") question = `the attempts are used up: ${(t.dispatchError ?? "").trim() || "no reason recorded"}`;
      else if ((review || t.status === "in_progress") && agentAskInThread(thread)) question = "the agent's last word is a question";
      else if (review && personSpokeSinceReview(t.reviewAt, thread)) question = "a person wrote on the card after it was delivered";
      else if (review && (t.dispatchError ?? "").trim()) question = "the run ended on an error: the delivery may be partial";
      else if (review && t.deliveryCommit && deps.reviews?.hold(cardId, t.deliveryCommit)) question = deps.reviews.hold(cardId, t.deliveryCommit);
      else if (!review && t.dispatchState === "needs_input") question = "the card waits for an answer";
      else if (t.status === "in_progress" && !t.dispatchState) question = "a person holds the card: no agent was dispatched";

      const intent = t.autoMergeIntent ?? "board";
      const owners = effectiveOwners({
        board: t.ownership?.board ?? {}, card: t.ownership?.card ?? {},
        autoMergeIntent: intent, boardAutoMerge: settings.dispatchAutoMerge,
      });
      // The AI does its part, then a person says yes: no land of this server stands in for that yes.
      const asksPerson = owners.approval === "ai_ask" || owners.work === "ai_ask" || owners.review === "ai_ask"
        || (owners.conflict === "ai_ask" && !!t.ownership?.conflictByAi);
      // A card marked "no" never merges by itself, whatever land was asked before the mark.
      const mergeApproved = intent !== "no" && !asksPerson
        && (t.landIntent === "human" || (owners.approval === "ai" && (t.landIntent === "auto" || !labels.includes("visibile"))));

      let handedOver: string | null = null;
      if (t.status === "in_progress") {
        if (t.dispatchState === "delivered") handedOver = "delivered, not in review yet";
        else if (t.machineId) handedOver = "the machine that runs it decides its restart";
        else if (t.dispatchState === "queued") handedOver = "waiting for a free seat";
        else if (t.dispatchState === "waiting") handedOver = "declared wait";
      }
      const alive = deps.turnAlive(cardId);
      const block = deps.machineBlock();
      const deferred = t.dispatchDeferredUntil ? Date.parse(t.dispatchDeferredUntil) : NaN;

      const repoSide = await repoFacts(t);
      const reviewRequired = t.landIntent !== "human" && (deps.reviewRequired(t.projectId) || owners.approval !== "person");
      const reviewed: ReviewFact = t.deliveryCommit && sameCommit(t.ownership?.reviewOkCommit, t.deliveryCommit)
        ? { state: "pass", commit: t.deliveryCommit }
        // The AI's verdict does not stand in for a review somebody left to a person.
        : owners.review === "person" ? { state: "none", commit: null } : ownReview(t);
      // Asked only while a reviewer is about to start: GitHub is not polled for a card already reviewed.
      let reviewCi: ReviewCi | undefined;
      if (reviewRequired && owners.review !== "person" && reviewed.state === "none"
        && t.deliveryCommit && t.deliveryBranch && repoSide.pr.known && repoSide.pr.value.state !== "merged") {
        const repo = await deps.repoOf(t).catch(() => null);
        if (repo) reviewCi = await readReviewCi({ repo, branch: t.deliveryBranch, commit: t.deliveryCommit, since: t.reviewAt, now: (deps.now ?? Date.now)(), run: deps.run });
      }
      const noCode = review && !t.deliveryCommit ? await attempt(() => readNoCode(cardId, deps)) : undefined;

      return {
        cardId,
        projectId: t.projectId,
        status: t.status,
        archived: !!t.archived,
        round: t.dispatchAttempts,
        commit: t.deliveryCommit,
        holds: {
          taken: !!t.ownership?.hold,
          question,
          bounceCap: isHeldByBounceCap(t.description),
          deferredUntil: Number.isFinite(deferred) ? deferred : null,
          blocked: !!t.blockedBy && t.blockedBy.status !== "done" && !t.blockedBy.archived,
          openSteps: (t.subtaskCount ?? 0) > (t.subtaskDoneCount ?? 0),
          handedOver,
        },
        policy: {
          dispatchOn: settings.autoDispatch && !settings.dispatchPaused,
          checksDeclared: settings.reviewChecks.length > 0,
          owners,
          // An automatic merge needs an independent verdict, so it needs the review (KANBAN-RECON-03).
          // A person who asked for the land does not wait for the scheduled reviewer.
          reviewRequired,
          mergeApproved,
          landRequested: mergeApproved && !!t.landIntent,
        },
        turn: alive === null ? unknown("no liveness answer") : known(alive ? "live" : "none"),
        machine: block === undefined ? unknown("the resource gauge is not ready") : known({ block }),
        quota: known({ spentUntil: deps.quotaSpentUntil() }),
        ...repoSide,
        checks: await checksFact(t, repoSide.pr),
        noCode,
        review: known(reviewed),
        reviewCi,
        land: known(deps.landPending(cardId) || (review && t.stage === "ci") ? "queued" : "idle"),
        conflictStuck: sameCommit(t.ownership?.conflictStuckCommit, t.deliveryCommit),
        landFailure: deps.landFailure?.(cardId) ?? null,
      };
    },
  };
}
