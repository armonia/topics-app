/**
 * State of a card -> next step. Pure: no clock, no database, no network
 * (KANBAN-RECON-01). At most one step, and every open card gets an answer.
 *
 * A fact that could not be read stops at the first place it is needed: the
 * answer is then "wait", never an action.
 */
import type { ActionKey, CardFacts, Decision, Fact, Step } from "./types";

/** Why a card is sent back for its conflict: the port tells this bounce from a rejection by it. */
export const CONFLICT_BOUNCE_REASON = "the branch conflicts with main";

/** Head of the reason of a send-back for a red pull request CI; the check's name follows. */
export const PR_CI_RED_REASON = "the pull request CI is red";
/** Reason of a review started although the pull request CI could not be read. */
export const REVIEW_CI_UNREAD_REASON = "no review of the delivered commit, pull request CI not read";
export const RETRY_UNREADABLE_MS = 5 * 60_000;
export const RETRY_BUSY_MS = 5 * 60_000;
export const RETRY_DEPENDENCY_MS = 30 * 60_000;
export const PERSON_REMINDER_MS = 24 * 60 * 60_000;
/** A machine fault is rerun this many times per commit, then a person looks (KANBAN-RECON-07). */
export const MAX_CI_ATTEMPTS = 6;
export const CI_RETRY_MS = 10 * 60_000;

export function sameCommit(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return false;
  const n = Math.min(a.length, b.length);
  return n >= 7 && a.slice(0, n).toLowerCase() === b.slice(0, n).toLowerCase();
}

export function decide(f: CardFacts, now: number): Decision {
  const wait = (reason: string, after = RETRY_BUSY_MS): Decision => ({ kind: "wait", reason, resumeAt: now + after });
  const busy = (reason: string): Decision => ({ kind: "wait", reason, resumeAt: now + RETRY_BUSY_MS, busy: true });
  const until = (reason: string, resumeAt: number): Decision => ({ kind: "wait", reason, resumeAt });
  const person = (reason: string): Decision => ({ kind: "person", reason, resumeAt: now + PERSON_REMINDER_MS });
  const unread = (name: string, fact: { why: string }): Decision =>
    wait(`cannot read ${name}: ${fact.why}`, RETRY_UNREADABLE_MS);
  const act = (step: Step, reason: string, round = f.round): Decision =>
    ({ kind: "act", step, commit: f.commit ?? "", round, reason });

  if (f.archived || f.status === "done") return { kind: "none" };

  if (f.holds.taken) return person("a person took the card");
  if (!f.turn.known) return unread("the agent's turn", f.turn);
  if (f.turn.value === "live") return busy("an agent is at work");
  if (f.holds.question) return person(`a question for a person: ${f.holds.question}`);
  if (f.holds.bounceCap) return person("the bounce cap left the card to a person");
  if (f.holds.deferredUntil !== null && f.holds.deferredUntil > now) return until("declared wait", f.holds.deferredUntil);
  if (f.holds.blocked) return wait("waiting on another card", RETRY_DEPENDENCY_MS);
  if (f.status === "backlog") return person("parked in backlog until a person moves it to todo");

  if (f.status === "todo" || f.status === "in_progress") {
    if (f.policy.owners.work === "person") return person("the work is a person's");
    if (f.status === "in_progress" && f.holds.handedOver) return wait(f.holds.handedOver);
    if (!f.policy.dispatchOn) return wait("dispatch is off or paused for this board", RETRY_DEPENDENCY_MS);
    if (!f.quota.known) return unread("the quota", f.quota);
    const spentUntil = f.quota.value.spentUntil;
    if (spentUntil !== null && spentUntil > now) return until("the model quota is spent", spentUntil);
    if (!f.machine.known) return unread("the machine", f.machine);
    if (f.machine.value.block) return wait(`no room to start an agent: ${f.machine.value.block}`);
    return act("start_agent", f.status === "todo" ? "queued with no agent" : "in progress with no live turn");
  }

  // Review.
  if (!f.commit) {
    if (!f.noCode) return person("delivered without a commit: a person closes it");
    if (!f.noCode.known) return unread("the delivery without code", f.noCode);
    if (f.holds.openSteps) return person("the card still has open steps");
    const n = f.noCode.value;
    if (n.verdict === "wait") return wait(n.why, RETRY_DEPENDENCY_MS);
    return n.verdict === "close" ? act("close", n.why) : person(n.why);
  }
  if (!f.land.known) return unread("the land queue", f.land);
  if (f.land.value === "queued") return busy("a merge is already in progress");
  if (!f.branch.known) return unread("git", f.branch);
  if (!f.pr.known) return unread("GitHub", f.pr);
  if (f.branch.value.onMain || f.pr.value.state === "merged") {
    const outside = f.branch.value.outside;
    if (outside) return person(`the branch also has commit ${outside.slice(0, 10)}, which is not on main`);
    return act("close", "the delivered commit is already on main");
  }
  if (!f.branch.value.exists) return person("the delivery branch is gone and its commit is not on main");
  if (f.holds.openSteps) return person("the card still has open steps");
  if (f.pr.value.conflicting) {
    if (f.policy.owners.conflict === "person") return person("the conflict with main is a person's to resolve");
    if (f.conflictStuck) return person("the conflict with main is still there after the capped rounds");
    return act("bounce", CONFLICT_BOUNCE_REASON);
  }

  // A red of the machine is rerun whether or not the board declares a bar: a merge needs the pull request green.
  const ci = f.checks.known && sameCommit(f.checks.value.commit, f.commit) ? f.checks.value : null;
  if (ci && (ci.head || f.policy.checksDeclared) && ci.state === "fail_infra") {
    if (ci.attempt >= MAX_CI_ATTEMPTS) {
      return person(`CI failed for a machine reason ${ci.attempt} times on this commit${ci.why ? `: ${ci.why}` : ""}`);
    }
    const again = (ci.failedAt ?? 0) + CI_RETRY_MS;
    if (ci.attempt > 0 && again > now) return until("CI failed for a machine reason: rerun soon", again);
    return { kind: "act", step: "rerun_ci", commit: ci.head ?? f.commit, round: ci.attempt, reason: "CI failed for a reason outside the code" };
  }
  if (ci?.head && ci.state === "running" && f.reviewCi?.kind !== "expired") return busy("CI is running on the pull request");

  if (f.policy.checksDeclared) {
    if (!f.checks.known) return unread("the checks", f.checks);
    const c = f.checks.value;
    if (!sameCommit(c.commit, f.commit) || c.state === "unmeasured") return act("measure_checks", "no verdict on the delivered commit");
    if (c.state === "running") return busy("checks are running");
    if (c.state === "fail") return act("bounce", "checks are red on the delivered commit");
  }

  if (f.policy.owners.review === "person") {
    if (!f.review.known) return unread("the review", f.review);
    if (f.review.value.state !== "pass" || !sameCommit(f.review.value.commit, f.commit)) return person("waiting for a person's review");
  } else if (f.policy.reviewRequired) {
    if (!f.review.known) return unread("the review", f.review);
    const r = f.review.value;
    if (!sameCommit(r.commit, f.commit) || r.state === "none") {
      // The reviewer starts on a green pull request only (`review-ci-gate.ts`).
      const pr = f.reviewCi;
      if (pr?.kind === "red") return act("bounce", `${PR_CI_RED_REASON}: ${pr.name}`);
      if (pr?.kind === "waiting") return wait(`waiting for the pull request CI before the review: ${pr.why}`);
      if (pr?.kind === "expired") return person(`the pull request CI did not conclude, no reviewer started: ${pr.why}`);
      return act("review", pr?.kind === "unread" ? REVIEW_CI_UNREAD_REASON : "no review of the delivered commit");
    }
    if (r.state === "running") return busy("the review is running");
    if (r.state === "reject") return act("bounce", "the review rejected the delivery");
  }

  if (!f.policy.mergeApproved) return person("waiting for a person to approve the merge");
  if (f.pr.value.behind) return act("rebase_base", "the branch is behind main");
  // Round 0: the retries of a merge are counted per commit, whatever the work round.
  return act("merge", "green, approved, not on main yet", 0);
}

/** `moot` = the card moved on: the request is over, whatever came of it. */
export type EffectState = "present" | "in_flight" | "absent" | "moot" | "unknown";

/**
 * Is the effect of `key` already in the state? Asked before redoing anything
 * after a restart (KANBAN-RECON-02).
 */
export function effectState(key: ActionKey, f: CardFacts): EffectState {
  const closed = f.status === "done" || f.archived;
  // Sent back, another commit, or closed: a step on a delivery either happened or is moot.
  const moved = closed || f.status !== "review" || (key.commit !== "" && f.commit !== null && !sameCommit(f.commit, key.commit));
  const from = <T>(fact: Fact<T>, read: (v: T) => EffectState): EffectState => (fact.known ? read(fact.value) : "unknown");

  switch (key.step) {
    case "start_agent":
      if (closed || f.status === "review" || f.round > key.round) return "present";
      return from(f.turn, (t) => (t === "live" ? "in_flight" : "absent"));
    case "measure_checks":
      if (moved) return "present";
      return from(f.checks, (c) => {
        if (!sameCommit(c.commit, key.commit) || c.state === "unmeasured") return "absent";
        return c.state === "running" ? "in_flight" : "present";
      });
    case "review":
      if (moved) return "present";
      return from(f.review, (r) => {
        if (!sameCommit(r.commit, key.commit) || r.state === "none") return "absent";
        return r.state === "running" ? "in_flight" : "present";
      });
    case "rerun_ci":
      // Keyed by the commit the runs are about, which a realigned pull request moves past the delivery.
      if (closed || f.status !== "review") return "present";
      return from(f.checks, (c) => {
        if (!sameCommit(c.head ?? c.commit, key.commit)) return "present";
        if (c.state === "running") return "in_flight";
        return c.state === "pass" || c.state === "fail" || c.attempt > key.round ? "present" : "absent";
      });
    case "bounce":
      return moved || f.round > key.round ? "present" : "absent";
    case "rebase_base":
      if (moved) return "present";
      return from(f.pr, (p) => (p.behind ? "absent" : "present"));
    case "merge": {
      if (closed) return "present";
      if (!f.land.known) return "unknown";
      if (f.land.value === "queued") return "in_flight";
      // Sent back without landing: the attempt stays counted against its commit.
      if (f.status !== "review") return "moot";
      if (!f.branch.known || !f.pr.known) return "unknown";
      if (moved) return "moot";
      return f.branch.value.onMain || f.pr.value.state === "merged" ? "present" : "absent";
    }
    case "close":
      return closed ? "present" : "absent";
  }
}
