/**
 * Read-only comparison with today's code: it never asks the old doors what they
 * think, it watches what they DID to the card between two passes.
 */
import { sameCommit } from "./decide";
import type { CardFacts, Decision, Step } from "./types";
import type { CardRecord, Divergence } from "./ledger";

/** Today's slowest sweep runs every 10 minutes: idle past this is a difference. */
export const IDLE_GRACE_MS = 15 * 60_000;

/** The part of the facts that today's doors change. An unread fact stays null. */
export interface Observed {
  status: CardFacts["status"];
  commit: string | null;
  round: number;
  turn: "live" | "none" | null;
  checks: string | null;
  review: string | null;
  land: "idle" | "queued" | null;
  onMain: boolean | null;
}

export function observe(f: CardFacts): Observed {
  return {
    status: f.status,
    commit: f.commit,
    round: f.round,
    turn: f.turn.known ? f.turn.value : null,
    checks: f.checks.known ? `${f.checks.value.state}:${f.checks.value.commit ?? ""}:${f.checks.value.attempt}` : null,
    review: f.review.known ? `${f.review.value.state}:${f.review.value.commit ?? ""}` : null,
    land: f.land.known ? f.land.value : null,
    onMain: f.branch.known && f.pr.known ? f.branch.value.onMain || f.pr.value.state === "merged" : null,
  };
}

/** The steps today's code visibly took between two observations. */
export function todaySteps(prev: Observed, cur: Observed): Step[] {
  const out = new Set<Step>();
  const open = (s: Observed["status"]) => s === "todo" || s === "in_progress";
  if (prev.turn === "none" && cur.turn === "live") out.add("start_agent");
  if (prev.status === "todo" && cur.status === "in_progress") out.add("start_agent");
  if (prev.status === "review" && open(cur.status)) out.add("bounce");
  if (prev.status === "review" && cur.status === "review" && prev.commit && cur.commit && !sameCommit(prev.commit, cur.commit)) out.add("rebase_base");
  if (prev.checks && cur.checks && prev.checks !== cur.checks) {
    const [before] = prev.checks.split(":");
    const [after] = cur.checks.split(":");
    if (after !== "unmeasured") out.add(before === "fail_infra" ? "rerun_ci" : "measure_checks");
  }
  if (prev.review && cur.review && prev.review !== cur.review && !cur.review.startsWith("none")) out.add("review");
  if (prev.land === "idle" && cur.land === "queued") out.add("merge");
  if (prev.onMain === false && cur.onMain === true) out.add("merge");
  if (prev.status !== "done" && cur.status === "done") out.add("close");
  return [...out];
}

const describe = (d: Decision): string => (d.kind === "act" ? d.step : d.kind);

export function compare(prev: CardRecord, cur: CardFacts, now: number): Divergence[] {
  let before: Observed;
  try { before = JSON.parse(prev.observed) as Observed; } catch { return []; }
  // Nothing was ever observed (the first read failed): nothing to compare with.
  if (!before.status) return [];
  const after = observe(cur);
  const mine = prev.decision;
  const base = {
    cardId: cur.cardId,
    projectId: cur.projectId,
    mine: describe(mine),
    commit: mine.kind === "act" ? mine.commit : before.commit ?? "",
    round: mine.kind === "act" ? mine.round : before.round,
    reason: mine.kind === "none" ? "" : mine.reason,
  };
  const steps = todaySteps(before, after);
  const wanted = mine.kind === "act" ? mine.step : null;
  // A land both merges and closes: seeing either one confirms either decision.
  const lands = (s: Step) => s === "merge" || s === "close";
  const agreed = !!wanted && steps.some((s) => s === wanted || (lands(s) && lands(wanted)));
  const out: Divergence[] = [];
  if (steps.length > 0 && !agreed) out.push({ ...base, kind: "today_acted", today: steps.join("+") });
  if (steps.length === 0 && wanted && now - prev.since >= IDLE_GRACE_MS) out.push({ ...base, kind: "today_idle", today: "nothing" });
  return out;
}
