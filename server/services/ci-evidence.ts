/**
 * The e2e, unit and static-check evidence of a delivery, read from pull request CI (KANBAN-84).
 *
 * WHY IT EXISTS. Until 15/09/2026 the board's sixth check was
 * `bun run check:e2e-touched`, which runs Playwright with Chromium inside the
 * agent's worktree. That night agents downloaded Chromium onto the owner's Mac
 * to run it, where no Chromium may live. The same measurement, and more, already
 * runs in the `CI` workflow of every pull request: the PR tier on eight shards
 * (`e2e (1)`..`e2e (8)`) plus the touched specs in a job of their own, `e2e (0)`.
 *
 * WHAT IT DOES. After every local command of the delivery is green (the gate gave
 * its lane back first), the server, never the agent:
 *  1. pushes the EXACT measured commit to the card's branch, forcing only with a
 *     lease on a remote head this branch's reflog already had;
 *  2. opens or reuses a draft pull request towards main;
 *  3. polls GitHub every minute for the latest `pull_request` run of ci.yml whose
 *     head is that commit, and reads only `prepare-e2e` and `e2e (N)` for the
 *     e2e row, and only the step "Unit + integration tests" of the `check` job
 *     for the unit row (that step is the verdict of the `unit` jobs, the
 *     serial runner split by suite root into parallel jobs).
 * Green only when every e2e job (or that step) concluded `success`; red on a
 * `failure`; anything else is NOT MEASURED (exit 97), never a pass.
 *
 * With both rows declared the delivery pushes once, opens one draft and runs one
 * poll loop: both verdicts come from the same run of the same commit.
 *
 * NOT MEASURED IS AN OUTCOME, NOT A DEAD END (KANBAN-93). A run that ENDED
 * without a verdict — cancelled, superseded, finished without the job or the
 * step a row reads — cannot be read again: re-delivering the same commit pushes
 * nothing (the branch is already there), reuses the same draft and finds the
 * same dead run. Measured on 17/09/2026: 15 of the last 100 shas with a
 * `pull_request` run of ci.yml were already in that state. So the loop asks
 * GitHub for ONE more attempt of that run (the rerun changes `run_attempt`, not
 * the sha) and keeps polling; when it cannot, the row says that only a new
 * commit unblocks it. It also leaves at the first red instead of waiting out the
 * other row — the same rule the local commands follow — and a branch with no
 * commit of its own is NOT MEASURED, never two greens.
 *
 * AND THE RERUN NEVER TOUCHES A RED (KANBAN-93, read with its own rule). One more
 * attempt is for a run that ended with nothing to say; a row that failed for real
 * has said it, and re-running it would throw that verdict away and answer with the
 * next attempt instead: "retry until it passes" on a CI gate.
 *
 * EVERY ROW ALSO WAITS FOR THE «RUST SERVER» RUN of the commit, when there is
 * one: server-rs.yml builds and tests what ci.yml does not.
 *
 * A CARD DOES NOT SAY GREEN ON A COMMIT WHOSE CI IS RED (KANBAN-86). The rows read
 * a SLICE of the run, which is right for what they measure and narrower than what
 * the card then writes: on 17/09/2026 two deliveries closed `pass` with their own
 * pull request `completed/failure` at a step no row looks at. So the round does
 * not close all-green while the run it read is red: every row keeps in its tail
 * what it did measure and carries the job and step that failed. The red is read
 * from the JOBS, not only from the run's conclusion, because the all-green close
 * does not wait for the run to end and a job of it can already be red while
 * `status` still says `in_progress`. Nothing is re-measured here, it is a field
 * of the same answer.
 *
 * ONE RERUN PER RUN, AND `run_attempt` IS WHERE THAT IS WRITTEN. Nothing in this
 * process may count the rerun: the delivery is a row on `pending_deliveries`
 * that `resumePendingDeliveries` re-issues on the same commit after every
 * restart (44 of them in 25.7 hours against a CI wait of 15-25 minutes), so a
 * local flag asks again at every boot. The attempt number of the run answers
 * both ends of it: above 1 the rerun is already spent, and a rerun of ours is
 * only observed once it has grown.
 *
 * Between two polls no child process is alive: each git/gh call is a short argv
 * spawn at agent priority with its own 60 s cap on its whole process group, and it
 * never throws.
 */
import { spawn } from "node:child_process";
import { ciEvidenceJobName, ciEvidenceWorkflow, E2E_CI_CHECK, GATES_CI_CHECK, NOT_MEASURED_EXIT, UNIT_CI_CHECK, type CheckRun, type ReviewCheck } from "../../shared/board";
import { lowPriorityArgv } from "../lib/low-priority";
import { ChecksInterruptedError } from "./checks-gate";
import { cardTag, reusablePullRequest, supersedePreviousDelivery } from "./ci-supersede";
import { CI_PUSH_TIMEOUT_MS, type CiStep, pushRejectedAsNonFastForward, reportStepFault } from "./ci-evidence-fault";
import { reviewChecksStopping } from "./review-checks-brakes";
import { GITHUB_QUEUE_FULL_CODE, cancelRunsInBulk, githubGate, githubLane, isGithubCall } from "./github-gate";
import { GITHUB_LOCKED_CODE, withGithubToken } from "./github-token";
import { slimBody, splitIncluded } from "./github-etag";
export { slimBody, splitIncluded };
import type { QueueMode } from "./merge-queue";
import { mergeQueuePort, type RequeueState } from "./merge-queue-graphql";
import type { MergeGroupRun } from "./merge-group-verdict";
import { redLogRows } from "./ci-fail-log";

/** No verdict this long after the push is NOT MEASURED (42 min measured in a 10-PR burst). */
export const CI_E2E_DEADLINE_MS = 60 * 60_000;
/** A run lasts at least 14 minutes: one read a minute is plenty. */
export const CI_POLL_MS = 60_000;
/** A run is created within seconds; past this, a missing run asks whether the PR conflicts. */
export const CI_NO_RUN_GRACE_MS = 5 * 60_000;
/**
 * Consecutive failed GitHub reads that end the wait, and the reads a rerun is
 * granted before it counts as never happened. One number, because it answers one
 * question: how many times this loop reads GitHub before calling an answer
 * final. `gh run rerun` exits 0 the moment GitHub accepts the request, but
 * `actions/runs?head_sha=` kept answering with the old attempt for a while, and
 * `cancel-in-progress` can cancel the new one straight away. Every other read
 * here already had these tries; the rerun had exactly one, and a single stale
 * read closed the round with "only a new commit can" while the new attempt was
 * running and would go green.
 */
export const CI_API_ERRORS_MAX = 5;
/** A git or gh call that hangs is an error, not a wait. */
export const CI_CALL_TIMEOUT_MS = 60_000;
export const CI_CONFIG_PATH = ".github/workflows/ci.yml";
export const CI_BASE_BRANCH = "main";
/** The label `visual.yml` reads to regenerate the reference screenshots on a pull request. */
export const SCREENSHOT_LABEL = "aggiorna-screenshot";

export interface PullRequestWithLabels { number: number; labels?: Array<{ name?: string }> }

/** True when a pull request other than `pr` still carries the label that asks for the reference screenshots. */
export function otherPullRequestHoldsScreenshotLabel(prs: PullRequestWithLabels[], pr: number): boolean {
  return prs.some((p) => p.number !== pr && (p.labels ?? []).some((l) => l.name === SCREENSHOT_LABEL));
}

/** What unblocks a row whose run ended without a verdict, in the words of the card. */
const NEEDS_A_NEW_COMMIT = "this same commit cannot be measured again, only a new commit can";
/**
 * A DELIVERY WITH NOTHING OF ITS OWN IS SKIPPED, NOT NOT MEASURED.
 *
 * Until 17/11/2026 this returned `notMeasured`, which `runChecksGate` reads as
 * a row that FAILED to measure and refuses `update_task(status="review")` for
 * it. The reasoning behind that (kept here, not followed anymore): this shape
 * is indistinguishable, from here, from one that is real damage — a commit on
 * the wrong branch, a worktree reset onto `main`, a rebase that dropped
 * commits — and a plain green row would be the exact lie `review-checks.ts`
 * warns against for local rails.
 *
 * In practice it blocked every card whose work genuinely lives outside the
 * repo (a question, an analysis, headless work): `gh pr create` was never
 * even reached, there was nothing to push, and the card bounced to review
 * twice in a row on nothing but "no commit of its own" (card 9f9663cc,
 * 17/11/2026). Nothing to measure is a legitimate outcome, not a defect, so
 * it is reported as `ciSkipped`: `ok: true` so the gate lets the delivery
 * through, `skipped: true` so the card never claims a CI verdict nobody ran.
 * A branch that truly lost its commits still looks the same from here; that
 * mistake shows up in the delivery's own diff, which this row does not read.
 */
const NO_OWN_COMMIT =
  `no commit of its own beyond ${CI_BASE_BRANCH}: nothing to push, nothing for a CI run to measure. ` +
  `Either the work of this card is already in ${CI_BASE_BRANCH}, or it never touched the repo at all.`;
const E2E_JOB = /^e2e( \(\d+\))?$/;
const PREPARE_JOB = "prepare-e2e";
/** The first job of ci.yml: the e2e shards of a run can only be skipped on purpose once it answered. */
const CHANGES_JOB = "changes";
/**
 * THE E2E OF A PULL REQUEST RUN IN THE MERGE GROUP (18/12/2026). Every card paid two
 * full CI runs, ~28 jobs each, on an organisation that may run 20 at once: the merge
 * queue sat still for hours. The pull request now runs only the fast checks (gates,
 * the unit tests it touches) and ci.yml skips its e2e jobs; the merge group still runs
 * the whole suite before main moves. So a pull request run whose `changes` job is green
 * and whose e2e jobs are all `skipped` is not a run without a verdict: the row says the
 * e2e is the queue's, as a skipped row (`ok`, never a claimed pass).
 */
export const E2E_DEFERRED_TO_QUEUE =
  "the pull request CI runs no e2e: the merge group runs the whole e2e suite before main moves";
/** The jobs whose red stops the e2e shards of a pull request (scripts/e2e-stop-on-red.sh). */
const SHARD_STOPPERS = new Set(["unit", "gates"]);
/** The job and step of ci.yml whose conclusion is the unit verdict. */
export const UNIT_JOB = "check";
export const UNIT_STEP = "Unit + integration tests";
/** The job and exact steps in ci.yml whose result backs the local static-check rows. */
export const GATES_JOB = "gates";
export const GATES_STEPS = {
  typecheck: "Typecheck (client + server ratchet + e2e)",
  lint: "Lint client + relay worker + server (eslint)",
  staticGuardRails: "Static guard rails (any in 6 ratcheted files / NUL / unreferenced code (an import from a test counts as a use) / eslint-disable / test skip / long dash / bloat / UI language / E2E sleeps)",
} as const;

export type GithubRun = {
  id: number;
  head_sha: string;
  event: string;
  path: string;
  status: string;
  conclusion: string | null;
  html_url: string;
  run_attempt?: number;
};

export type GithubStep = {
  name: string;
  status: string;
  conclusion: string | null;
};

export type GithubJob = {
  id: number;
  name: string;
  status: string;
  conclusion: string | null;
  html_url?: string;
  steps?: GithubStep[];
};

export type CiEvidence =
  | { kind: "pending"; run: GithubRun | null }
  | { kind: "pass"; run: GithubRun; jobs: GithubJob[] }
  | { kind: "fail"; run: GithubRun; jobs: GithubJob[]; failed: GithubJob[]; redElsewhere?: string }
  | { kind: "notMeasured"; run: GithubRun | null; reason: string }
  /** The pull request run left every e2e job to the merge group on purpose: nothing to read here, nothing missing either. */
  | { kind: "deferred"; run: GithubRun; reason: string };

/** `git@github.com:owner/name.git` or `https://github.com/owner/name(.git)` to `owner/name`. */
export function repoFromRemote(url: string): string | null {
  const m = url.trim().match(/^(?:git@github\.com:|ssh:\/\/git@github\.com\/|https:\/\/(?:[^@/]+@)?github\.com\/)([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/);
  return m ? m[1]! : null;
}

/**
 * Which attempt of a run this is, 1 when GitHub does not say. It is the only
 * trace of a rerun that survives a restart of this server: a run re-run keeps
 * its id and its sha and only this number grows.
 */
export const runAttempt = (run: GithubRun): number => {
  const n = Math.trunc(Number(run.run_attempt));
  return Number.isFinite(n) && n >= 1 ? n : 1;
};

/** The run whose verdict counts: ci.yml, `pull_request`, this very commit, highest id. */
export function latestCiRun(sha: string, runs: GithubRun[], workflowFile?: string | null): GithubRun | null {
  const config = workflowFile ? `.github/workflows/${workflowFile}` : CI_CONFIG_PATH;
  const mine = runs.filter((r) => r.head_sha === sha && r.event === "pull_request"
    && (r.path === config || r.path.startsWith(`${config}@`)));
  return mine.reduce<GithubRun | null>((best, r) => (!best || r.id > best.id ? r : best), null);
}

/** The job of ci.yml that runs the specs a pull request touched, for the screens. Its red step is a warning, never the job's verdict. */
export const PR_SCREENS_JOB = "e2e screens (pull request)";
const TOUCHED_STEP = "E2E dei file toccati (pull request, per gli scatti)";
const TOUCHED_WARN_STEP = "Warn on a red touched spec";

/** The screens job when `check:e2e-touched` ended red on it (the warn step only runs then), else null. */
function redTouchedSpecs(jobs: GithubJob[]): GithubJob | null {
  const screens = jobs.find((j) => j.name === PR_SCREENS_JOB);
  const steps = screens?.steps ?? [];
  const red = steps.some((s) => s.name === TOUCHED_STEP && s.status === "completed" && s.conclusion === "failure")
    || steps.some((s) => s.name === TOUCHED_WARN_STEP && s.status === "completed" && s.conclusion === "success");
  return screens && red ? screens : null;
}

/** The e2e outcome of `sha`, given the runs listed for it and the jobs of its latest run. */
export function readE2eEvidence(sha: string, runs: GithubRun[], jobs: GithubJob[]): CiEvidence {
  const run = latestCiRun(sha, runs);
  if (!run) return { kind: "pending", run: null };
  if (run.status === "completed" && run.conclusion === "cancelled") {
    return { kind: "notMeasured", run, reason: "the latest CI run for this commit was cancelled or superseded" };
  }
  const prepare = jobs.find((j) => j.name === PREPARE_JOB);
  // Since #3202 a pull request skips `prepare-e2e` (the e2e plan lives in `changes`):
  // skipped is not a red, only a real failure means the shards could not start.
  if (prepare && prepare.status === "completed" && prepare.conclusion !== "success" && prepare.conclusion !== "skipped") {
    return { kind: "notMeasured", run, reason: `${PREPARE_JOB} concluded ${prepare.conclusion ?? "without a conclusion"}: the e2e shards did not run` };
  }
  const e2e = jobs.filter((j) => E2E_JOB.test(j.name));
  const changes = jobs.find((j) => j.name === CHANGES_JOB);
  if (e2e.length > 0 && changes?.conclusion === "success"
    && e2e.every((j) => j.status === "completed" && j.conclusion === "skipped")) {
    // The full e2e is the queue's, but the touched specs of the card ran in
    // PR_SCREENS_JOB and its red step is only a warning there (the job is green):
    // a red touched spec stops the delivery here, not one merge-queue round later.
    const screens = jobs.find((j) => j.name === PR_SCREENS_JOB);
    if (screens && screens.status !== "completed") return { kind: "pending", run };
    const red = redTouchedSpecs(jobs);
    if (red) return { kind: "fail", run, jobs: [red], failed: [red] };
    return { kind: "deferred", run, reason: E2E_DEFERRED_TO_QUEUE };
  }
  if (e2e.length === 0) {
    return run.status === "completed"
      ? { kind: "notMeasured", run, reason: "the CI run finished without any e2e job" }
      : { kind: "pending", run };
  }
  if (!e2e.every((j) => j.status === "completed")) return { kind: "pending", run };
  const failed = e2e.filter((j) => j.conclusion === "failure");
  if (failed.length) {
    // ON A PULL REQUEST THE SHARDS STOP THEMSELVES WHEN unit OR gates IS RED
    // (scripts/e2e-stop-on-red.sh) and end `failure` about a minute after that
    // red. Read as a plain e2e red, this row closed the round first: the card
    // said "e2e rossi" and never named gates, and the unit row, still waiting
    // for the `check` job, read NOT MEASURED, "not a red of the code", on a
    // run whose unit tests were red. So the row waits for `check` (the job the
    // unit row reads), then points at the job that is red, as KANBAN-86 does.
    const stoppers = jobs.filter((j) => SHARD_STOPPERS.has(j.name) && j.conclusion === "failure");
    if (stoppers.length === 0) return { kind: "fail", run, jobs: e2e, failed };
    const check = jobs.find((j) => j.name === UNIT_JOB);
    if (run.status !== "completed" && check?.status !== "completed") return { kind: "pending", run };
    const redElsewhere = runRedElsewhere(run, jobs.filter((j) => !E2E_JOB.test(j.name))) ?? undefined;
    return { kind: "fail", run, jobs: e2e, failed, redElsewhere };
  }
  if (e2e.every((j) => j.conclusion === "success")) return { kind: "pass", run, jobs: e2e };
  const odd = e2e.filter((j) => j.conclusion !== "success").map((j) => `${j.name} ${j.conclusion ?? "none"}`);
  return { kind: "notMeasured", run, reason: `e2e jobs without a verdict: ${odd.join(", ")}` };
}

/**
 * The unit outcome of `sha`: the conclusion of the step "Unit + integration tests"
 * of job `check` in its latest run. The step is read as soon as it completes, even
 * while the rest of the job runs. A step skipped or cancelled, a job that ended
 * before the step (its setup failed), or no such step is NOT MEASURED, never green.
 */
export function readUnitEvidence(sha: string, runs: GithubRun[], jobs: GithubJob[]): CiEvidence {
  const run = latestCiRun(sha, runs);
  if (!run) return { kind: "pending", run: null };
  if (run.status === "completed" && run.conclusion === "cancelled") {
    return { kind: "notMeasured", run, reason: "the latest CI run for this commit was cancelled or superseded" };
  }
  const job = jobs.find((j) => j.name === UNIT_JOB);
  if (!job) {
    return run.status === "completed"
      ? { kind: "notMeasured", run, reason: `the CI run finished without the ${UNIT_JOB} job` }
      : { kind: "pending", run };
  }
  const step = job.steps?.find((s) => s.name === UNIT_STEP);
  if (step?.status === "completed") {
    if (step.conclusion === "success") return { kind: "pass", run, jobs: [job] };
    if (step.conclusion === "failure") return { kind: "fail", run, jobs: [job], failed: [job] };
    return { kind: "notMeasured", run, reason: `the step "${UNIT_STEP}" concluded ${step.conclusion ?? "without a conclusion"}` };
  }
  if (job.status !== "completed") return { kind: "pending", run };
  return {
    kind: "notMeasured", run,
    reason: step
      ? `the ${UNIT_JOB} job concluded ${job.conclusion ?? "without a conclusion"} before the step "${UNIT_STEP}" finished`
      : `the ${UNIT_JOB} job concluded ${job.conclusion ?? "without a conclusion"} without running the step "${UNIT_STEP}"`,
  };
}

/** The selected static-check steps of job `gates`; an active job remains pending. */
export function readGatesEvidence(sha: string, runs: GithubRun[], jobs: GithubJob[]): CiEvidence {
  const run = latestCiRun(sha, runs);
  if (!run) return { kind: "pending", run: null };
  if (run.status === "completed" && run.conclusion === "cancelled") {
    return { kind: "notMeasured", run, reason: "the latest CI run for this commit was cancelled or superseded" };
  }
  const gate = jobs.find((candidate) => candidate.name === GATES_JOB);
  if (!gate) {
    return run.status === "completed"
      ? { kind: "notMeasured", run, reason: `the CI run finished without the ${GATES_JOB} job` }
      : { kind: "pending", run };
  }
  if (gate.status !== "completed") return { kind: "pending", run };

  const steps = Object.values(GATES_STEPS).map((name) => ({ name, step: gate.steps?.find((candidate) => candidate.name === name) }));
  const missing = steps.filter(({ step }) => !step).map(({ name }) => name);
  if (missing.length) {
    return { kind: "notMeasured", run, reason: `the ${GATES_JOB} job finished without the steps ${missing.join(", ")}` };
  }

  const failedSteps = steps.filter(({ step }) => step?.conclusion === "failure");
  if (failedSteps.length || gate.conclusion === "failure") {
    return { kind: "fail", run, jobs: [gate], failed: [gate] };
  }

  const unfinished = steps.filter(({ step }) => step?.status !== "completed" || step.conclusion !== "success");
  if (unfinished.length) {
    return {
      kind: "notMeasured", run,
      reason: `${GATES_JOB} finished without a successful verdict from ${unfinished.map(({ name }) => name).join(", ")}`,
    };
  }
  if (gate.conclusion !== "success") {
    return { kind: "notMeasured", run, reason: `${GATES_JOB} concluded ${gate.conclusion ?? "without a conclusion"}` };
  }
  return { kind: "pass", run, jobs: [gate] };
}

/**
 * THE RUN THESE ROWS READ IS RED SOMEWHERE ELSE (KANBAN-86), said with the job
 * and the step that failed, or null when nothing in it is red yet.
 *
 * The two rows read a SLICE of the proof — the step "Unit + integration tests"
 * and the four e2e shards — which is the right slice for what they measure, and
 * the card then writes a sentence wider than what they know. On 17/09/2026 two
 * of the three real deliveries of the night (`topics/clumsy-wren` run 35168540957,
 * `topics/imperial-canal` run 35169547221) had `checks_state = 'pass'` and a green
 * chip while their own pull request run was `completed/failure`: the `check` job
 * failed at the step "Bundle size budget", after the unit step, which no row reads.
 *
 * This is NOT a sixth gate: it re-measures nothing, it is a field of the same two
 * answers (`runs`, `jobs`) the poll loop already has in hand.
 *
 * THE ANSWER IS IN `jobs` BEFORE IT IS IN `run`, and waiting for the run is a
 * hole this guard cannot afford. The all-green close does not wait for the run:
 * it fires the moment the last row it declares has a verdict. Probed: run
 * `in_progress` with one job still alive, `check` ALREADY `completed/failure` at
 * the step "Bundle size budget", the unit step green and the four shards green
 * gave `rows.ok = [true, true]` and `ciRunRed = [null, null]` while reading the
 * run's own conclusion. The likelier shape is narrower and just as green: every
 * job finished and the run not yet flipped to `completed` between the `runs()`
 * and the `jobs()` of the same poll. On the 33 runs of `ci.yml` measured on
 * 17/09/2026 the last job is always an e2e shard and `check` ends 2.8 to 10.7
 * minutes earlier, so today that window is seconds wide; it opens as soon as
 * `check`, or `tauri` with a cold Rust cache, outlasts the shards. So: while the
 * run is still going, a job of it that is already red IS the answer. Once the
 * run has concluded, its own conclusion is the truth (GitHub computed it over
 * all the jobs, `continue-on-error` included) and the jobs only say where.
 */
export function runRedElsewhere(run: GithubRun | null, jobs: GithubJob[]): string | null {
  if (!run) return null;
  const over = run.status === "completed";
  if (over && run.conclusion === "success") return null;
  // A cancelled run, or a cancelled job (a newer push superseded it), measured nothing: it is not a red.
  if (over && run.conclusion === "cancelled") return null;
  const broken = jobs.filter((j) => j.conclusion && j.conclusion !== "success" && j.conclusion !== "skipped" && j.conclusion !== "cancelled");
  if (!over && broken.length === 0) return null;
  const named = broken.map((j) => {
    const step = j.steps?.find((s) => s.conclusion && s.conclusion !== "success" && s.conclusion !== "skipped");
    return step ? `job ${j.name} at the step "${step.name}" (${step.conclusion})` : `job ${j.name} (${j.conclusion})`;
  });
  const head = over
    ? `the CI run of this commit concluded ${run.conclusion ?? "without a conclusion"}`
    : "the CI run of this commit is already red while it is still going";
  return `${head}: ${named.length ? named.join(", ") : "no job of it says where"}`;
}

/**
 * The green row of a round the run itself contradicts: what it measured stays in
 * the tail word for word — the unit step WAS green and saying so is correct — and
 * the row stops being a green, because the card's verdict is the OR of its rows
 * and a card cannot call itself green on a red CI.
 */
function contradictedByItsRun(row: CheckRun, why: string): CheckRun {
  return { ...row, ok: false, code: 1, ciRunRed: why, tail: `${row.tail}\n${why}` };
}

const isUnitRow = (check: ReviewCheck): boolean => check.cmd.trim() === UNIT_CI_CHECK.cmd;
const isGatesRow = (check: ReviewCheck): boolean => check.cmd.trim() === GATES_CI_CHECK.cmd;

/**
 * The job-level outcome of ANY GitHub Actions job by name — the board's
 * configuration for a repo that is not topics-app, which has its own CI and its
 * own job names (a board whose repo has its own GitHub CI). Coarser than the three
 * special readers above on purpose: it has no step of its own to look inside,
 * only `job.conclusion`.
 */
export function readGenericJobEvidence(
  jobName: string, sha: string, runs: GithubRun[], jobs: GithubJob[],
  workflow: string | null = null, jobsOfRun: Map<number, GithubJob[]> = new Map(),
): CiEvidence {
  const run = latestCiRun(sha, runs, workflow);
  if (run && workflow) jobs = jobsOfRun.get(run.id) ?? [];
  if (!run) return { kind: "pending", run: null };
  if (run.status === "completed" && run.conclusion === "cancelled") {
    return { kind: "notMeasured", run, reason: "the latest CI run for this commit was cancelled or superseded" };
  }
  const job = jobs.find((j) => j.name === jobName);
  if (!job) {
    return run.status === "completed"
      ? { kind: "notMeasured", run, reason: `the CI run finished without the job "${jobName}"` }
      : { kind: "pending", run };
  }
  if (job.status !== "completed") return { kind: "pending", run };
  if (job.conclusion === "success") return { kind: "pass", run, jobs: [job] };
  if (job.conclusion === "failure") return { kind: "fail", run, jobs: [job], failed: [job] };
  return { kind: "notMeasured", run, reason: `the job "${jobName}" concluded ${job.conclusion ?? "without a conclusion"}` };
}

/** The workflow of the visual screens: its jobs are not in ci.yml, so the e2e row reads them from here. */
export const VISUAL_WORKFLOW = "visual.yml";

/** Every pull request run of the visual workflow for `sha`, newest first. */
export function visualRuns(sha: string, runs: GithubRun[]): GithubRun[] {
  const config = `.github/workflows/${VISUAL_WORKFLOW}`;
  return runs.filter((r) => r.head_sha === sha && r.event === "pull_request" && (r.path === config || r.path.startsWith(`${config}@`)))
    .sort((a, b) => b.id - a.id);
}

/**
 * The visual workflow of `sha` as a verdict on the e2e row. A pull request whose
 * `screens` job is red, or whose `regenerate` could not redo the baselines
 * ("a person looks"), is a red delivery: reading only ci.yml called it green and
 * woke a reviewer on it (card b5ee95ea, run 50779036948). No visual run at all
 * is no opinion, never a red.
 */
export function readVisualEvidence(sha: string, runs: GithubRun[], jobsOfRun: Map<number, GithubJob[]>): CiEvidence | null {
  // A `labeled` event makes a newer run with `screens` skipped: it must not hide the real one.
  const candidates = visualRuns(sha, runs);
  const run = candidates.find((r) => {
    const s = (jobsOfRun.get(r.id) ?? []).find((j) => j.name === "screens");
    return s && s.conclusion !== "skipped";
  }) ?? candidates[0];
  if (!run) return null;
  const jobs = jobsOfRun.get(run.id) ?? [];
  const screens = jobs.find((j) => j.name === "screens");
  const regenerate = jobs.find((j) => j.name === "regenerate");
  if (!screens) return run.status === "completed" ? null : { kind: "pending", run };
  if (screens.status !== "completed" || (regenerate && regenerate.status !== "completed")) return { kind: "pending", run };
  if (regenerate?.conclusion === "failure") return { kind: "fail", run, jobs: [screens, regenerate], failed: [regenerate] };
  if (screens.conclusion === "failure") {
    // `regenerate` exits 0 even when it redid nothing: only a committed baseline cures a red screens.
    const commit = jobs.find((j) => j.name === "commit-baselines");
    if (commit && commit.status !== "completed") return { kind: "pending", run };
    if (commit?.conclusion !== "success") return { kind: "fail", run, jobs: [screens], failed: [screens] };
  }
  return null;
}

/** The workflow that builds and tests the Rust server; ci.yml runs neither. */
export const RUST_WORKFLOW = "server-rs.yml";
const isRustRun = (run: GithubRun): boolean => run.path.split("@")[0] === `.github/workflows/${RUST_WORKFLOW}`;

/** The «Rust server» run of `sha` as a verdict on any row; null when there is none or it passed. */
export function readRustEvidence(sha: string, runs: GithubRun[], jobsOfRun: Map<number, GithubJob[]>): CiEvidence | null {
  const run = latestCiRun(sha, runs, RUST_WORKFLOW);
  if (!run) return null;
  if (run.status !== "completed") return { kind: "pending", run };
  if (run.conclusion === "success") return null;
  if (run.conclusion !== "failure" && run.conclusion !== "timed_out") {
    return { kind: "notMeasured", run, reason: `the Rust server run of this commit concluded ${run.conclusion ?? "without a conclusion"}` };
  }
  const jobs = jobsOfRun.get(run.id) ?? [];
  return { kind: "fail", run, jobs, failed: jobs.filter((j) => j.conclusion === "failure" || j.conclusion === "timed_out") };
}

/** The outcome a declared CI row reads from the runs of its commit. */
export function readCiEvidence(check: ReviewCheck, sha: string, runs: GithubRun[], jobs: GithubJob[], jobsOfRun?: Map<number, GithubJob[]>): CiEvidence {
  const base = readCiEvidenceOfCi(check, sha, runs, jobs, jobsOfRun);
  if (base.kind !== "pass" && base.kind !== "deferred") return base;
  const others = jobsOfRun ?? new Map<number, GithubJob[]>();
  const visual = check.cmd.trim() === E2E_CI_CHECK.cmd ? readVisualEvidence(sha, runs, others) : null;
  return visual ?? readRustEvidence(sha, runs, others) ?? base;
}

function readCiEvidenceOfCi(check: ReviewCheck, sha: string, runs: GithubRun[], jobs: GithubJob[], jobsOfRun?: Map<number, GithubJob[]>): CiEvidence {
  if (isUnitRow(check)) return readUnitEvidence(sha, runs, jobs);
  if (isGatesRow(check)) return readGatesEvidence(sha, runs, jobs);
  const genericJob = check.cmd.trim() === E2E_CI_CHECK.cmd ? null : ciEvidenceJobName(check);
  if (genericJob) return readGenericJobEvidence(genericJob, sha, runs, jobs, ciEvidenceWorkflow(check), jobsOfRun);
  return readE2eEvidence(sha, runs, jobs);
}

type RunContext = { repo?: string; prUrl?: string };

function contextLines(run: GithubRun | null, ctx: RunContext): string[] {
  return [
    ...(ctx.prUrl ? [`PR: ${ctx.prUrl}`] : []),
    ...(run ? [`run: ${run.html_url}`] : []),
  ];
}

/** A NOT MEASURED row: code 97, the reason first. Never `timedOut`. */
export function ciNotMeasured(check: ReviewCheck, reason: string, extra: RunContext & { ms?: number; run?: GithubRun | null; transient?: boolean } = {}): CheckRun {
  return {
    name: check.name, cmd: check.cmd, ok: false, code: NOT_MEASURED_EXIT, ms: extra.ms ?? 0,
    timedOut: false, notMeasured: true, ...(extra.transient ? { transient: true } : {}),
    tail: [`NOT MEASURED: ${reason}`, ...contextLines(extra.run ?? null, extra)].join("\n"),
  };
}

/**
 * MEASURING AGAIN IS WORTH IT: no row is red, and a row without a verdict says
 * its cause passes by itself (`transient`).
 *
 * Measured on 133 rounds: 29% of the `e2e-ci` rows ended with no verdict, most
 * of them on the 60-minute deadline while the run sat in the runner queue. The
 * gate read them as a failed delivery and handed the card back to its agent,
 * which had nothing to fix: same commit, same run, only later. A dead end (the
 * rerun spent, a conflict with main, a branch someone else pushed) is NOT
 * transient: only a new commit or a person unblocks it, and the agent is told.
 */
export function ciRemeasurable(rows: readonly CheckRun[]): boolean {
  if (rows.some((r) => !r.ok && !r.notMeasured && !r.timedOut)) return false;
  return rows.some((r) => r.notMeasured === true && r.transient === true);
}

/**
 * A CI ROW BELONGS TO THE HEAD IT WAS READ ON. A row that names the head of its
 * run and that head is not the commit being measured is evidence of an earlier
 * delivery (a green run of the previous tip next to a queued run of the new one),
 * and writing it as a verdict of this commit lands code nobody measured. It
 * becomes a transient NOT MEASURED row, so the round is measured again.
 */
export function ciRowOfThisHead(row: CheckRun, check: ReviewCheck, commit: string | null): CheckRun {
  if (!row.ciCommit || !commit) return row;
  const n = Math.min(row.ciCommit.length, commit.length);
  if (n >= 7 && row.ciCommit.slice(0, n) === commit.slice(0, n)) return row;
  return ciNotMeasured(check, `the CI evidence describes commit ${row.ciCommit.slice(0, 8)}, not ${commit.slice(0, 8)}`, { transient: true });
}

/** A SKIPPED row: nothing of this card's own to measure. `ok: true`, so the review gate lets the delivery through; `skipped: true`, so the card never reads it as a verdict GitHub never gave. */
export function ciSkipped(check: ReviewCheck, reason: string): CheckRun {
  return { name: check.name, cmd: check.cmd, ok: true, code: 0, ms: 0, timedOut: false, skipped: true, tail: `SKIPPED: ${reason}` };
}

/** A row the pull request CI left to the merge group: skipped like `ciSkipped`, and it says why. */
export function ciDeferredToQueue(check: ReviewCheck, reason: string, ctx: RunContext & { ms?: number; run: GithubRun }): CheckRun {
  return {
    ...ciSkipped(check, reason), ms: ctx.ms ?? 0, deferredToQueue: true, ciCommit: ctx.run.head_sha,
    tail: [`SKIPPED: ${reason}`, ...contextLines(ctx.run, ctx)].join("\n"),
  };
}

/** The CheckRun of a settled outcome (a pending one is not a row). */
export function ciCheckRun(check: ReviewCheck, outcome: Exclude<CiEvidence, { kind: "pending" }>, ms: number, ctx: RunContext = {}, failRows: readonly string[] = []): CheckRun {
  if (outcome.kind === "notMeasured") return ciNotMeasured(check, outcome.reason, { ...ctx, ms, run: outcome.run });
  if (outcome.kind === "deferred") return ciDeferredToQueue(check, outcome.reason, { ...ctx, ms, run: outcome.run });
  // A verdict of the Rust server run has its own jobs, not the steps the row reads in ci.yml.
  const rust = !!outcome.run && isRustRun(outcome.run);
  const unit = !rust && isUnitRow(check);
  const gates = !rust && isGatesRow(check);
  const genericJob = unit || gates || check.cmd.trim() === E2E_CI_CHECK.cmd ? null : ciEvidenceJobName(check);
  const label = rust ? "Rust server" : unit ? "unit tests" : gates ? "typecheck, lint and static guard rails" : genericJob ? `job ${genericJob}` : "e2e";
  const gateSteps = gates ? [
    ...Object.values(GATES_STEPS).map((name) => `${name} ${outcome.jobs[0]?.steps?.find((candidate) => candidate.name === name)?.conclusion ?? "without a conclusion"}`),
    ...(outcome.jobs[0]?.steps ?? []).filter((extra) => extra.conclusion === "failure" && !(Object.values(GATES_STEPS) as string[]).includes(extra.name)).map((extra) => `${extra.name} failure`), // a red step outside GATES_STEPS, e.g. a spec-flow check
  ] : [];
  const jobList = unit
    ? `step "${UNIT_STEP}" of job ${UNIT_JOB}: ${outcome.kind === "pass" ? "success" : "failure"}`
    : gates
      ? `job ${GATES_JOB}: ${outcome.jobs[0]?.conclusion ?? outcome.kind}; steps: ${gateSteps.join(", ")}`
    : `jobs: ${outcome.jobs.map((j) => `${j.name} ${j.conclusion}`).join(", ")}`;
  if (outcome.kind === "pass") {
    return {
      name: check.name, cmd: check.cmd, ok: true, code: 0, ms, timedOut: false,
      ...(outcome.run ? { ciCommit: outcome.run.head_sha } : {}),
      tail: [`${label} green on the pull request CI`, ...contextLines(outcome.run, ctx), jobList].join("\n"),
    };
  }
  const repoFlag = ctx.repo ? ` -R ${ctx.repo}` : "";
  const elsewhere = outcome.redElsewhere;
  const failureDetails = gates
    ? ["Log: apri il job gates nei controlli della pull request."]
    : outcome.failed.map((j) => `log of ${j.name}: gh run view --job ${j.id} --log-failed${repoFlag}`);
  return {
    name: check.name, cmd: check.cmd, ok: false, code: 1, ms, timedOut: false,
    ...(elsewhere ? { ciRunRed: elsewhere } : {}),
    ...(outcome.run ? { ciCommit: outcome.run.head_sha } : {}),
    tail: [
      `${label} red on the pull request CI: ${outcome.failed.map((j) => j.name).join(", ")}`,
      ...(elsewhere ? [`look there first, the shards stop when unit or gates is red: ${elsewhere}`] : []),
      ...contextLines(outcome.run, ctx),
      jobList,
      ...failureDetails,
      ...failRows,
    ].join("\n"),
  };
}

/** A call's answer: a value, or the error it came back with. Never an exception. */
export type Got<T> = { ok: true; value: T } | { ok: false; error: string };

export interface GithubPort {
  ownCommits(cwd: string, sha: string, base: string): Promise<Got<number>>;
  branch(cwd: string): Promise<Got<string>>;
  repo(cwd: string): Promise<Got<string>>;
  push(cwd: string, sha: string, branch: string, lease?: string): Promise<Got<"pushed" | "non-fast-forward">>;
  remoteHead(cwd: string, branch: string): Promise<Got<string | null>>;
  inReflog(cwd: string, branch: string, sha: string): Promise<Got<boolean>>;
  /**
   * True when `sha` is an ancestor of `of` in THIS checkout's object store.
   *
   * Exit 1 - «no» - is an answer, not a failure; anything else (a sha this clone
   * never fetched, a broken repo) is a failed read and MUST NOT be read as a
   * `false`, because the one caller uses `false` to delete a branch on origin.
   */
  contains(cwd: string, sha: string, of: string): Promise<Got<boolean>>;
  /** The open pull request whose head is `branch`, or null. The SAME lookup that opens the draft and the one that closes it. */
  openPullRequest(cwd: string, repo: string, branch: string): Promise<Got<PullRequestRef | null>>;
  draftPullRequest(cwd: string, repo: string, branch: string, title: string, body: string): Promise<Got<PullRequestRef>>;
  /** The MERGED pull requests of `branch`, newest first (`merged-pr-proof.ts`). */
  mergedPullRequests?(cwd: string, repo: string, branch: string): Promise<Got<QueuedPullRequest[]>>;
  closePullRequest(cwd: string, repo: string, pr: number, comment: string): Promise<Got<"closed">>;
  /**
   * Moves the label that asks for the reference screenshots to be regenerated from the card's
   * earlier pull requests (any state) that still wear it to `pr`. Optional so older fakes keep compiling.
   */
  carryScreenshotLabel?(cwd: string, repo: string, tag: string, pr: number): Promise<Got<"carried" | "none">>;
  setPullRequestTitle?(cwd: string, repo: string, pr: number, title: string): Promise<Got<"titled">>; // optional: older fakes keep compiling
  /** Takes a draft pull request out of draft, so GitHub will actually merge it. */
  markReady(cwd: string, repo: string, pr: number): Promise<Got<"ready">>;
  /**
   * Turns on GitHub's own auto-merge (a merge commit, never squash or rebase:
   * the tree must match the pull_request run that already tested it).
   * `subject` becomes the merge commit's message, so it keeps following the
   * `merge task <id>: <title>` convention several callers parse off main
   * (task-diff-range.ts, landing-audit.ts) instead of GitHub's own default.
   */
  enableAutoMerge(cwd: string, repo: string, pr: number, subject: string, opts?: { queue?: boolean }): Promise<Got<"enabled">>;
  /**
   * Whether `main` of the repo sits behind GitHub's merge queue (cached, merge-queue.ts).
   * Optional so the fakes of older tests keep compiling: absent means "no queue". "unknown" is never "off".
   */
  mergeQueue?(cwd: string, repo: string): Promise<QueueMode>;
  /** The branch's latest pull request on GitHub, any state, or null: read every land, so a restart sees what the queue did. */
  queueState?(cwd: string, repo: string, branch: string): Promise<Got<QueuedPullRequest | null>>;
  /** What a re-enqueue needs to know about an open pull request: node id, head, mergeability and the required checks red on its head. Optional: older fakes keep compiling. */
  requeueState?(cwd: string, repo: string, pr: number): Promise<Got<RequeueState>>;
  /** Puts the pull request back in the merge queue (GraphQL `enqueuePullRequest`), only if its head is still `expectedHead`. Never `gh pr merge`. */
  enqueuePullRequest?(cwd: string, pullRequestId: string, expectedHead: string): Promise<Got<"enqueued">>;
  /** The jobs of the pull request's latest `merge_group` run, or null when the queue never ran one: why the queue threw it out. */
  mergeGroupRun?(cwd: string, repo: string, pr: number): Promise<Got<MergeGroupRun | null>>;
  /** The last lines of a job's log, for the card the red goes back to. */
  jobLogTail?(cwd: string, repo: string, jobId: number): Promise<Got<string>>;
  /** Turns GitHub's auto-merge back off, so a land that gave up is not merged later behind its back. */
  disableAutoMerge(cwd: string, repo: string, pr: number): Promise<Got<"disabled">>;
  /** What the pull request looks like right now: still a draft, merged, and the merge commit GitHub produced. */
  pullRequestState(cwd: string, repo: string, pr: number): Promise<Got<PullRequestState>>;
  /** `deleted`, or `absent` when the remote branch was already gone: both are "nothing left on origin". */
  deleteRemoteBranch(cwd: string, branch: string): Promise<Got<"deleted" | "absent">>;
  runs(repo: string, sha: string): Promise<Got<GithubRun[]>>;
  jobs(repo: string, runId: number): Promise<Got<GithubJob[]>>;
  mergeState(repo: string, pr: number): Promise<Got<string>>;
  /** One more attempt of a run that ended without a verdict: same sha, new `run_attempt`. */
  rerun(repo: string, runId: number): Promise<Got<void>>;
  /** Every open pull request of the repo with its head branch and title: the card filter runs in code, on the title. */
  openPullRequests(cwd: string, repo: string): Promise<Got<OpenPullRequest[]>>;
  /** The pull request runs of one branch, any status. */
  branchRuns(repo: string, branch: string): Promise<Got<GithubRun[]>>;
  cancelRun(repo: string, runId: number): Promise<Got<void>>;
  /** Many cancellations as ONE bulk operation (github-gate.ts: paced, or sent from a node); one answer per id. */
  cancelRuns?(repo: string, runIds: readonly number[]): Promise<Array<Got<void>>>;
  failedLog?(repo: string, jobId: number): Promise<Got<string>>;
}

export type PullRequestRef = { number: number; url: string; /** The commit the pull request currently points at, when the lookup asked for it. */ headRefOid?: string; /** The tip of the base branch the pull request is measured against, when the lookup asked for it. */ baseRefOid?: string };
export type PullRequestState = {
  isDraft: boolean; merged: boolean; mergeCommit: string | null;
  /** Some check of the pull request has not concluded yet. */ checksPending?: boolean;
  /** Every concluded check passed and at least one did: no checks at all is not green (#2579). Skipped/neutral jobs do not count. */
  checksGreen?: boolean;
};
/** `armed`: auto-merge on or in the queue. `dequeued`: the last queue event after the head's last push is a removal. */
export type QueuedPullRequest = { number: number; state: "OPEN" | "CLOSED" | "MERGED"; mergeCommit: string | null; headRefOid: string | null; armed: boolean; dequeued: boolean; /** The pull request targets the repository's default branch, as GitHub says; absent when not asked or the answer did not say. */ intoDefault?: boolean; /** Name of the base branch; absent when not asked. */ base?: string; /** Removals from the merge queue since the head's last push; absent when not asked. */ dequeues?: number; /** When it was merged; absent when not asked or not merged. */ mergedAt?: string };
export type OpenPullRequest = PullRequestRef & { headRefName: string; title: string; isDraft?: boolean };

type Spawned = { code: number; out: string; err: string };

/**
 * One git or gh call, capped for real. The child leads its own process group and
 * the cap kills the whole group, then answers without waiting for the pipes:
 * `git push` runs the pre-push hook and `ssh` as children, and a SIGKILL of git
 * alone left them holding stdout, so the call returned only when they exited
 * (96 s with a 95 s hook; never with an ssh on a half-open connection), and the
 * delivery's 60 minute deadline, checked only after the push, was never reached.
 */
/** How long the output of an exited call may keep draining through a lingering child. */
const EXIT_DRAIN_MS = 2_000;

export async function spawnCapped(argv: string[], cwd: string, capMs = CI_CALL_TIMEOUT_MS): Promise<Spawned> {
  if (isGithubCall(argv)) {
    // The server's one GitHub queue, BEFORE the cap starts. A full queue answers like a failed call (never a throw).
    try { await githubGate().acquire(githubLane(argv)); }
    catch (e) { return { code: GITHUB_QUEUE_FULL_CODE, out: "", err: e instanceof Error ? e.message : String(e) }; }
  }
  return withGithubToken(argv, (env) => spawnOnce(argv, cwd, capMs, env), (err) => ({ code: GITHUB_LOCKED_CODE, out: "", err }));
}

function spawnOnce(argv: string[], cwd: string, capMs: number, extra: Record<string, string>): Promise<Spawned> {
  return new Promise((resolve) => {
    const ownGroup = process.platform !== "win32";
    let out = "";
    let err = "";
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const settle = (r: Spawned) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(r);
    };
    const [bin, ...args] = lowPriorityArgv(argv);
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(bin!, args, {
        cwd, detached: ownGroup, stdio: ["ignore", "pipe", "pipe"],
        env: { ...process.env, ...extra, GIT_TERMINAL_PROMPT: "0", GH_PROMPT_DISABLED: "1" },
      });
    } catch (e) {
      settle({ code: 127, out: "", err: e instanceof Error ? e.message : String(e) });
      return;
    }
    child.stdout?.on("data", (d: Buffer) => { out += d.toString(); });
    child.stderr?.on("data", (d: Buffer) => { err += d.toString(); });
    child.on("error", (e) => settle({ code: 127, out, err: e.message }));
    child.on("close", (code, signal) => settle({ code: code ?? (signal ? 137 : 1), out, err }));
    // The call is over when git exits. A child it left behind holding the pipe
    // must not turn a finished push into a timeout: give the output a moment to
    // drain, then answer with git's own code and kill what is left.
    child.on("exit", (code, signal) => {
      setTimeout(() => {
        if (settled) return;
        try { if (ownGroup && child.pid) process.kill(-child.pid, "SIGKILL"); } catch { /* already gone */ }
        settle({ code: code ?? (signal ? 137 : 1), out, err });
      }, EXIT_DRAIN_MS).unref?.();
    });
    timer = setTimeout(() => {
      try {
        if (ownGroup && child.pid) process.kill(-child.pid, "SIGKILL");
        else child.kill("SIGKILL");
      } catch { /* already gone */ }
      settle({ code: 137, out, err: `${err}\nkilled after ${Math.round(capMs / 1000)} s`.trim() });
    }, capMs);
  });
}

const failed = (argv: string[], r: Spawned): { ok: false; error: string } =>
  ({ ok: false, error: `${argv.slice(0, 3).join(" ")} exited ${r.code}: ${(r.err || r.out).trim().slice(0, 400)}` });

async function call<T>(argv: string[], cwd: string, parse: (out: string) => T): Promise<Got<T>> {
  const r = await spawnCapped(argv, cwd);
  if (r.code !== 0) return failed(argv, r);
  try { return { ok: true, value: parse(r.out) }; } catch (e) {
    return { ok: false, error: `${argv.slice(0, 3).join(" ")}: unreadable answer (${e instanceof Error ? e.message : String(e)})` };
  }
}

/**
 * ETag cache of `gh api` GETs. Every card waiting on CI polls runs and jobs once
 * a minute and the REST quota of the token is shared with every other script:
 * a 304 answer to If-None-Match does not count against that quota, so an
 * unchanged run costs nothing. Bounded so a long-lived server does not grow it.
 */
const ETAG_CACHE = new Map<string, { etag: string; body: string }>();
export const ETAG_CACHE_MAX = 500;

/** `gh api <path>` with If-None-Match: a 304 returns the cached body for free. */
export async function conditionalApi(path: string, cwd: string, run: typeof spawnCapped = spawnCapped): Promise<Spawned> {
  const cached = ETAG_CACHE.get(path);
  const argv = ["gh", "api", "-i", path, ...(cached ? ["-H", `If-None-Match: ${cached.etag}`] : [])];
  const r = await run(argv, cwd);
  const { status, etag, body } = splitIncluded(r.out);
  if (cached && status === 304) return { code: 0, out: cached.body, err: "" };
  if (r.code !== 0) return { ...r, out: body };
  const slim = slimBody(body);
  if (etag) {
    ETAG_CACHE.delete(path);
    ETAG_CACHE.set(path, { etag, body: slim });
    if (ETAG_CACHE.size > ETAG_CACHE_MAX) ETAG_CACHE.delete(ETAG_CACHE.keys().next().value as string);
  }
  return { code: 0, out: slim, err: r.err };
}

async function conditionalCall<T>(path: string, parse: (out: string) => T): Promise<Got<T>> {
  const r = await conditionalApi(path, process.cwd());
  if (r.code !== 0) return failed(["gh", "api", path], r);
  try { return { ok: true, value: parse(r.out) }; } catch (e) {
    return { ok: false, error: `gh api ${path}: unreadable answer (${e instanceof Error ? e.message : String(e)})` };
  }
}

/**
 * The array under `field` of a GitHub answer, or an exception the caller turns
 * into a failed read. `gh api` can exit 0 with a body that has no such array
 * (`{"total_count":0}`, an error object): parsed as-is it was `undefined`, and
 * `runs.filter` threw far from here, inside the delivery.
 */
export function listField<T>(out: string, field: string): T[] {
  const value = (JSON.parse(out) as Record<string, unknown> | null)?.[field];
  if (!Array.isArray(value)) throw new Error(`no "${field}" array in the answer`);
  return value as T[];
}

/** The real port: git and gh as argv spawns, never a shell string. */
export function githubPort(): GithubPort {
  // Hoisted out of the literal because `draftPullRequest` calls it: the draft is
  // opened only when this lookup finds none, and the cleanup closes whatever it
  // finds, so both doors ask GitHub the same question.
  const openPullRequest: GithubPort["openPullRequest"] = (cwd, repo, branch) => call(
    ["gh", "pr", "list", "--repo", repo, "--head", branch, "--state", "open", "--json", "number,url,headRefOid,baseRefOid", "--limit", "1"], cwd,
    (o) => (JSON.parse(o) as PullRequestRef[])[0] ?? null);
  return {
    openPullRequest,
    ownCommits: (cwd, sha, base) => call(["git", "rev-list", "--count", `${base}..${sha}`], cwd, (o) => {
      const n = Number(o.trim());
      if (!Number.isInteger(n)) throw new Error("not a count");
      return n;
    }),
    branch: (cwd) => call(["git", "symbolic-ref", "--quiet", "--short", "HEAD"], cwd, (o) => o.trim()),
    repo: async (cwd) => {
      const got = await call(["git", "remote", "get-url", "origin"], cwd, (o) => o.trim());
      if (!got.ok) return got;
      const repo = repoFromRemote(got.value);
      return repo ? { ok: true, value: repo } : { ok: false, error: `origin is not a GitHub repository (${got.value})` };
    },
    push: async (cwd, sha, branch, lease) => {
      const argv = ["git", "push", "--porcelain",
        ...(lease ? [`--force-with-lease=refs/heads/${branch}:${lease}`] : []),
        "origin", `${sha}:refs/heads/${branch}`];
      const r = await spawnCapped(argv, cwd, CI_PUSH_TIMEOUT_MS);
      if (r.code === 0) return { ok: true, value: "pushed" };
      if (!lease && pushRejectedAsNonFastForward(`${r.out}\n${r.err}`)) return { ok: true, value: "non-fast-forward" };
      return failed(argv, r);
    },
    remoteHead: (cwd, branch) => call(["git", "ls-remote", "origin", `refs/heads/${branch}`], cwd,
      (o) => o.trim().split(/\s+/)[0] || null),
    inReflog: (cwd, branch, sha) => call(["git", "reflog", "show", "--format=%H", `refs/heads/${branch}`], cwd,
      (o) => o.split("\n").some((l) => l.trim() === sha)),
    contains: async (cwd, sha, of) => {
      const argv = ["git", "merge-base", "--is-ancestor", sha, of];
      const r = await spawnCapped(argv, cwd);
      if (r.code === 0) return { ok: true, value: true };
      if (r.code === 1) return { ok: true, value: false };
      return failed(argv, r);
    },
    closePullRequest: (cwd, repo, pr, comment) => call(["gh", "pr", "close", String(pr), "--repo", repo, "--comment", comment], cwd, () => "closed" as const),
    setPullRequestTitle: (cwd, repo, pr, title) => call(["gh", "pr", "edit", String(pr), "--repo", repo, "--title", title], cwd, () => "titled" as const),
    markReady: (cwd, repo, pr) => call(["gh", "pr", "ready", String(pr), "--repo", repo], cwd, () => "ready" as const),
    // Behind a merge queue the method and the message are the queue's (a squash per the ruleset): passing
    // --merge or --subject would contradict it, so `--auto` alone puts the pull request in line.
    enableAutoMerge: (cwd, repo, pr, subject, opts) => call(
      opts?.queue
        ? ["gh", "pr", "merge", String(pr), "--repo", repo, "--auto"]
        : ["gh", "pr", "merge", String(pr), "--repo", repo, "--merge", "--auto", "--subject", subject, "--body", ""],
      cwd, () => "enabled" as const),
    mergeQueue: async (cwd, repo) => {
      const { mergeQueueOn } = await import("./merge-queue");
      return mergeQueueOn(cwd, repo);
    },
    ...mergeQueuePort(call),
    disableAutoMerge: (cwd, repo, pr) => call(
      ["gh", "pr", "merge", String(pr), "--repo", repo, "--disable-auto"], cwd, () => "disabled" as const),
    pullRequestState: (cwd, repo, pr) => call(
      ["gh", "pr", "view", String(pr), "--repo", repo, "--json", "isDraft,state,mergeCommit,statusCheckRollup"], cwd, (o) => {
        const parsed = JSON.parse(o) as { isDraft: boolean; state: string; mergeCommit: { oid: string } | null; statusCheckRollup?: { status?: string; state?: string; conclusion?: string }[] | null };
        // A check run is done when its status is COMPLETED; a commit status when its state is not PENDING/EXPECTED.
        const checksPending = (parsed.statusCheckRollup ?? []).some((c) => (c.status ? c.status !== "COMPLETED" : c.state === "PENDING" || c.state === "EXPECTED"));
        const counted = (parsed.statusCheckRollup ?? []).filter((c) => c.conclusion !== "SKIPPED" && c.conclusion !== "NEUTRAL");
        const checksGreen = !checksPending && counted.length > 0 && counted.every((c) => (c.status ? c.conclusion === "SUCCESS" : c.state === "SUCCESS"));
        return { isDraft: parsed.isDraft, merged: parsed.state === "MERGED", mergeCommit: parsed.mergeCommit?.oid ?? null, checksPending, checksGreen };
      }),
    deleteRemoteBranch: async (cwd, branch) => {
      const argv = ["git", "push", "origin", "--delete", branch];
      const r = await spawnCapped(argv, cwd);
      if (r.code === 0) return { ok: true, value: "deleted" };
      // Already gone is the outcome we wanted, not a failure: the sweep runs on
      // the land, the superseded approval and the archive, and two of the three
      // can reach the same card.
      if (/remote ref does not exist/i.test(`${r.out}\n${r.err}`)) return { ok: true, value: "absent" };
      return failed(argv, r);
    },
    mergedPullRequests: async (cwd, repo, branch) => {
      const { fetchMergedPullRequests } = await import("./merged-pr-proof");
      return fetchMergedPullRequests(cwd, repo, branch);
    },
    draftPullRequest: async (cwd, repo, branch, title, body) => {
      const open = await openPullRequest(cwd, repo, branch);
      if (!open.ok) return open;
      if (open.value) return { ok: true, value: open.value };
      return call(["gh", "pr", "create", "--repo", repo, "--draft", "--base", CI_BASE_BRANCH, "--head", branch, "--title", title, "--body", body], cwd, (o) => {
        const url = o.trim().split("\n").pop() ?? "";
        const n = Number(url.match(/\/pull\/(\d+)/)?.[1]);
        if (!n) throw new Error(`no pull request URL in "${url}"`);
        return { number: n, url };
      });
    },
    carryScreenshotLabel: async (cwd, repo, tag, pr) => {
      // The label is spent (removed) once the baselines are committed, so a sibling pull request that still wears it is an unmet request.
      const held = await call(
        ["gh", "pr", "list", "--repo", repo, "--state", "all", "--search", `"${tag}" in:title`, "--json", "number,labels", "--limit", "20"], cwd,
        (o) => otherPullRequestHoldsScreenshotLabel(JSON.parse(o) as PullRequestWithLabels[], pr));
      if (!held.ok) return held;
      if (!held.value) return { ok: true, value: "none" };
      return call(["gh", "pr", "edit", String(pr), "--repo", repo, "--add-label", SCREENSHOT_LABEL], cwd, () => "carried" as const);
    },
    runs: (repo, sha) => conditionalCall(`repos/${repo}/actions/runs?head_sha=${sha}&event=pull_request&per_page=20`,
      (o) => listField<GithubRun>(o, "workflow_runs")),
    jobs: (repo, runId) => conditionalCall(`repos/${repo}/actions/runs/${runId}/jobs?filter=latest&per_page=100`,
      (o) => listField<GithubJob>(o, "jobs")),
    mergeState: (repo, pr) => call(["gh", "pr", "view", String(pr), "--repo", repo, "--json", "mergeable"], process.cwd(),
      (o) => String((JSON.parse(o) as Record<string, unknown>).mergeable ?? "")),
    rerun: (repo, runId) => call(["gh", "run", "rerun", String(runId), "--repo", repo], process.cwd(), () => undefined),
    openPullRequests: (cwd, repo) => call(
      ["gh", "pr", "list", "--repo", repo, "--state", "open", "--json", "number,url,headRefName,headRefOid,title,isDraft", "--limit", "200"], cwd,
      (o) => JSON.parse(o) as OpenPullRequest[]),
    branchRuns: (repo, branch) => conditionalCall(`repos/${repo}/actions/runs?branch=${encodeURIComponent(branch)}&event=pull_request&per_page=50`,
      (o) => listField<GithubRun>(o, "workflow_runs")),
    cancelRun: (repo, runId) => call(["gh", "run", "cancel", String(runId), "--repo", repo], process.cwd(), () => undefined),
    cancelRuns: async (repo, runIds) => (await cancelRunsInBulk(repo, runIds, process.cwd(), spawnCapped))
      .map((r): Got<void> => (r.code === 0 ? { ok: true, value: undefined } : failed(r.argv, r))),
    failedLog: (repo, jobId) => call(["gh", "api", `repos/${repo}/actions/jobs/${jobId}/logs`], process.cwd(), (o) => o),
  };
}

export type AwaitCiDeps = {
  port?: GithubPort;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  stopping?: () => boolean;
  pollMs?: number;
  deadlineMs?: number;
  noRunGraceMs?: number;
  apiErrorsMax?: number;
  /**
   * The links of the wait, as soon as they exist: the draft pull request right
   * after it is opened, the run at the first poll that sees it. Both were born
   * within seconds and reached the card only in the `tail` of the verdict, a
   * quarter of an hour later (run 35158365969: 22:34:48 to 22:49:48), so while
   * GitHub measured, the card had nothing to open. Called at most once per link
   * and never allowed to throw into the loop.
   */
  onCiWait?: (links: { prUrl: string; runUrl?: string }) => void;
};

/**
 * Pushes the measured commit, opens or reuses the draft PR and waits for the
 * verdict of every declared CI row on that commit: one push, one draft, one poll
 * loop for all of them. Resolves with one CheckRun per row, in the order given
 * (pass, fail or NOT MEASURED); rejects only with ChecksInterruptedError when the
 * server stops the checks.
 */
export async function awaitCiEvidence(
  input: {
    cwd: string; sha: string; taskId: string; checks: readonly ReviewCheck[]; onFault?: (step: CiStep, error: string) => void;
    /**
     * The branch this checkout was planted on, used only when the checkout
     * itself has none (a detached node-check checkout, pinned to the delivered
     * commit rather than to a branch tip). A checkout that does carry a branch
     * keeps answering for itself: `branch` is a fallback, never an override.
     */
    branch?: string | null;
  },
  deps: AwaitCiDeps = {},
): Promise<CheckRun[]> {
  const port = deps.port ?? githubPort();
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? ((ms: number) => Bun.sleep(ms));
  const stopping = deps.stopping ?? reviewChecksStopping;
  const pollMs = deps.pollMs ?? CI_POLL_MS;
  const deadlineMs = deps.deadlineMs ?? CI_E2E_DEADLINE_MS;
  const graceMs = deps.noRunGraceMs ?? CI_NO_RUN_GRACE_MS;
  const errorsMax = deps.apiErrorsMax ?? CI_API_ERRORS_MAX;
  const { cwd, sha, checks } = input;
  const startedAt = now();
  const elapsed = () => now() - startedAt;
  const halt = () => { if (stopping()) throw new ChecksInterruptedError(); };
  // Slept in one-second slices so a shutdown is noticed within a second.
  const pause = async (ms: number) => {
    for (let left = ms; left > 0; left -= 1_000) {
      halt();
      await sleep(Math.min(1_000, left));
    }
    halt();
  };
  const settled = new Map<ReviewCheck, CheckRun>();
  const open = () => checks.filter((c) => !settled.has(c));
  // Every row still open gets the same reason; the rows already settled keep theirs.
  const notMeasured = (reason: string, ctx: RunContext & { run?: GithubRun | null; transient?: boolean } = {}): CheckRun[] =>
    checks.map((c) => settled.get(c) ?? ciNotMeasured(c, reason, { ...ctx, ms: elapsed() }));
  // A cause that passes by itself: the same commit measured again can still give a verdict.
  const notYet = (reason: string, ctx: RunContext & { run?: GithubRun | null } = {}): CheckRun[] =>
    notMeasured(reason, { ...ctx, transient: true });
  const fault = (step: CiStep, reason: string, transient = false): CheckRun[] =>
    (reportStepFault({ taskId: input.taskId, sha }, step, reason, input.onFault), transient ? notYet(reason) : notMeasured(reason));
  const skipped = (reason: string): CheckRun[] => checks.map((c) => settled.get(c) ?? ciSkipped(c, reason));

  halt();
  const own = await port.ownCommits(cwd, sha, CI_BASE_BRANCH);
  if (!own.ok) return notYet(`cannot count the commits beyond ${CI_BASE_BRANCH}: ${own.error}`);
  // A GREEN THAT MEASURED NOTHING IS NOT A GREEN (`review-checks.ts` says it of
  // the local rails, and these rows exist for the same reason). Until 17/09/2026
  // a branch with nothing of its own beyond main came back as TWO greens with a
  // note in the tail — the shortest path there is to deliver a branch that
  // measures nothing at all.
  if (own.value === 0) return skipped(NO_OWN_COMMIT);
  const branch = await port.branch(cwd);
  const branchName = branch.ok && branch.value ? branch.value : input.branch;
  if (!branchName) return notMeasured(`the worktree is not on a branch${branch.ok ? "" : `: ${branch.error}`}`);
  const repo = await port.repo(cwd);
  if (!repo.ok) return notMeasured(repo.error);

  halt();
  // A new worktree means a new branch on every delivery, even when the sha is
  // bit-identical to the one just delivered. Reuse the pull request already
  // measuring it (KANBAN-115) instead of pushing again and opening a second one.
  const reused = await reusablePullRequest(port, { cwd, repo: repo.value, taskId: input.taskId, sha });
  if (!reused.ok) return fault("draft-pr", `cannot look up this card's open pull requests: ${reused.error}`, true);
  let pr: Got<PullRequestRef>;
  if (reused.value) {
    pr = { ok: true, value: reused.value };
  } else {
    const pushed = await port.push(cwd, sha, branchName);
    if (!pushed.ok) return fault("push", `push failed: ${pushed.error}`, true);
    if (pushed.value === "non-fast-forward") {
      const head = await port.remoteHead(cwd, branchName);
      if (!head.ok || !head.value) return notMeasured(`push rejected and the remote head is unreadable${head.ok ? "" : `: ${head.error}`}`);
      const known = await port.inReflog(cwd, branchName, head.value);
      if (!known.ok) return notMeasured(`push rejected and the branch reflog is unreadable: ${known.error}`);
      if (!known.value) {
        return notMeasured(`the remote branch ${branchName} has commits this worktree never had (${head.value.slice(0, 8)}): left untouched`);
      }
      const forced = await port.push(cwd, sha, branchName, head.value);
      if (!forced.ok || forced.value !== "pushed") return fault("push", `push with lease failed${forced.ok ? "" : `: ${forced.error}`}`);
    }

    pr = await port.draftPullRequest(cwd, repo.value, branchName,
      `board: ${branchName} ${cardTag(input.taskId)}`,
      `Draft opened by the Topics board for commit ${sha.slice(0, 8)} of card ${input.taskId.slice(0, 8)}, ` +
        "to read the pull request CI (e2e jobs, unit tests). Not a request to merge: a person marks it ready when the card lands.");
    // GitHub refuses a pull request with no diff against the remote base ("No commits
    // between main and <branch>"): local `main` was behind, or the commits are already
    // on the remote. Nothing for a CI run to measure, same outcome as no own commit.
    if (!pr.ok && /no commits between/i.test(pr.error)) return skipped(NO_OWN_COMMIT);
    if (!pr.ok) return fault("draft-pr", `cannot open or find the draft pull request: ${pr.error}`, true);
    await supersedePreviousDelivery(port, { cwd, repo: repo.value, taskId: input.taskId, branch: branchName, sha, pr: pr.value, baseBranch: CI_BASE_BRANCH })
      .catch(() => undefined);
    // A redelivery opens a NEW pull request: the request to regenerate the screenshots must follow it (417e8c5e, 5 rounds red).
    await port.carryScreenshotLabel?.(cwd, repo.value, cardTag(input.taskId), pr.value.number).catch(() => undefined);
  }
  const ctx: RunContext = { repo: repo.value, prUrl: pr.value.url };
  const pushedAt = now();
  let toldRunUrl = "";
  const tellWait = (runUrl?: string) => {
    try { deps.onCiWait?.({ prUrl: pr.value.url, ...(runUrl ? { runUrl } : {}) }); }
    catch { /* a link on the card: it must never stop the wait */ }
  };
  tellWait();

  let errors = 0;
  let lastError = "";
  let conflictProbed = false;
  /** Ids of the runs we asked GitHub to re-run: one rerun per run, whatever the number of workflows. */
  const rerunIds = new Set<number>();
  let rerunError = "";
  /** The attempts our reruns have to beat before a read is conclusive again (empty when none is pending). */
  let rerunAwaited: Array<{ file: string | null; attempt: number }> = [];
  let rerunReadsLeft = 0;
  /** The run a row reads, set on every pass of the loop below. */
  let runOfRow: (c: ReviewCheck) => GithubRun | null = () => null;
  let lastRun: GithubRun | null = null;
  /** A row whose run ended without a verdict says what unblocks it, once the rerun is spent. */
  type Settled = Exclude<CiEvidence, { kind: "pending" }>;
  const deadEnd = (check: ReviewCheck, outcome: Settled): Settled =>
    outcome.kind === "notMeasured" && rerunIds.has(runOfRow(check)?.id ?? -1)
      ? {
        ...outcome,
        reason: `${outcome.reason}; ${rerunError
          ? `asking GitHub to re-run it failed (${rerunError})`
          : "it was re-run once and still has no verdict"}: ${NEEDS_A_NEW_COMMIT}`,
      }
      : outcome;
  for (;;) {
    halt();
    const runs = await port.runs(repo.value, sha);
    let read: { runs: GithubRun[]; jobs: GithubJob[]; extra: Map<number, GithubJob[]> } | null = null;
    if (runs.ok) {
      const run = latestCiRun(sha, runs.value);
      const jobs = run ? await port.jobs(repo.value, run.id) : { ok: true as const, value: [] };
      // Rows that name another workflow file read the jobs of THAT run.
      const extra = new Map<number, GithubJob[]>();
      let extraError: string | null = null;
      const visual = checks.some((c) => c.cmd.trim() === E2E_CI_CHECK.cmd) ? [VISUAL_WORKFLOW] : [];
      for (const file of new Set([...checks.map(ciEvidenceWorkflow).filter((f): f is string => !!f), ...visual, RUST_WORKFLOW])) {
        const others = file === VISUAL_WORKFLOW ? visualRuns(sha, runs.value) : [latestCiRun(sha, runs.value, file)].filter((r): r is GithubRun => !!r);
        for (const other of others) {
          const got = await port.jobs(repo.value, other.id);
          if (got.ok) extra.set(other.id, got.value);
          else extraError = got.error;
        }
      }
      if (jobs.ok && !extraError) {
        errors = 0;
        read = { runs: runs.value, jobs: jobs.value, extra };
      } else {
        errors += 1;
        lastError = jobs.ok ? (extraError ?? "") : jobs.error;
      }
    } else {
      errors += 1;
      lastError = runs.error;
    }
    if (errors >= errorsMax) return notYet(`${errors} GitHub reads failed in a row: ${lastError}`, { ...ctx, run: lastRun });
    let noRun = false;
    const page = read;
    const run = page ? latestCiRun(sha, page.runs) : null;
    if (run && run.html_url !== toldRunUrl) {
      toldRunUrl = run.html_url;
      tellWait(run.html_url);
    }
    // A REREAD THAT STILL SHOWS THE OLD ATTEMPT IS NOT A VERDICT. `gh run rerun`
    // answers when GitHub accepts the request, not when the new attempt is
    // listed, so the read right after it can still be the dead run.
    if (page && rerunAwaited.length > 0) {
      // Still waiting while any rerun has not shown its new attempt.
      const beaten = rerunAwaited.every((w) => {
        const awaited = w.file ? latestCiRun(sha, page.runs, w.file) : run;
        return !!awaited && runAttempt(awaited) > w.attempt;
      });
      if (beaten) rerunAwaited = [];
      else if (rerunReadsLeft > 0) rerunReadsLeft -= 1;
      else rerunAwaited = []; // the grace is spent: read the run as it is
    }
    if (page && rerunAwaited.length === 0) {
      const readNow = (check: ReviewCheck) => readCiEvidence(check, sha, page.runs, page.jobs, page.extra);
      // Rows with no verdict on this run, the ones already closed included: a
      // row read as not measured while the run was still going (a `prepare-e2e`
      // that failed, a `check` job that died before its unit step) used to be
      // closed on the spot and never looked at again, so the run reaching
      // `completed` found nothing left open and the rerun below never fired.
      // Those are two of the three terminal cases KANBAN-93 names.
      const unmeasured = checks.filter((c) => {
        const done = settled.get(c);
        return done ? done.notMeasured === true : readNow(c).kind === "notMeasured";
      });
      // A RED ALREADY MEASURED IS NOT RE-RUN. The rerun exists for a run that
      // ended with NOTHING to say; a row that failed for real has said it, and
      // asking for one more attempt throws that verdict away — the `continue`
      // below jumps over the loop that closes the rows, so the second attempt
      // overwrites the first one's red, and a green second attempt turns a red
      // card into a green one. "Retry until it passes" on a CI gate, and the
      // opposite of ONE RED ENDS THE ROUND a few lines down. Reachable: the
      // `check` job dies before its unit step (Setup Bun, typecheck,
      // `cancel-in-progress`) while an e2e shard fails for real.
      // The run a row reads: ci.yml, the workflow its row names, or the Rust server run that holds it back.
      const runOf = (c: ReviewCheck): GithubRun | null => {
        const read = readNow(c);
        if (read.run && isRustRun(read.run)) return read.run;
        const file = ciEvidenceWorkflow(c);
        return file ? latestCiRun(sha, page.runs, file) : run;
      };
      const redAlready = checks.some((c) => {
        const done = settled.get(c);
        return done ? !done.ok && !done.notMeasured : readNow(c).kind === "fail";
      });
      // A RUN THAT ENDED WITHOUT A VERDICT: ONE MORE ATTEMPT, NOT ANOTHER GIRO.
      //
      // The readers answer `notMeasured` only when there is nothing left to wait
      // for, so a completed run with a row that has no verdict has nothing more
      // to give it. Re-delivering the same commit would push nothing (the branch
      // is already there), reuse the draft and find this same run: 15 of the
      // last 100 shas measured on 17/09/2026 were already parked there.
      // Only when the run itself is over, so a rerun cannot cut a shard still
      // running for the other row.
      runOfRow = runOf;
      // One rerun per completed run that holds a row with no verdict.
      const rerunTargets = new Map<number, { run: GithubRun; row: ReviewCheck }>();
      for (const c of unmeasured) {
        const r = runOf(c);
        if (r && r.status === "completed" && !rerunIds.has(r.id) && !rerunTargets.has(r.id)) rerunTargets.set(r.id, { run: r, row: c });
      }
      if (rerunTargets.size > 0 && !redAlready) {
        for (const id of rerunTargets.keys()) rerunIds.add(id);
        // Every row with no verdict is read again from here. The new attempt
        // re-measures it (a row already green or red measured something real on
        // this commit and is left alone), and when there is no new attempt the
        // re-read is what lets `deadEnd` say a new commit is needed: a row
        // closed on an EARLIER poll, while the run was still going, carries the
        // plain reason and `deadEnd` never saw it, so with the attempt already
        // above 1 the round used to close on that plain reason and the dead end
        // was mute again.
        for (const [check, row] of [...settled]) if (row.notMeasured) settled.delete(check);
        // THE RERUN IS SPENT ONCE PER RUN, NOT ONCE PER CALL. `rerunIds` is a
        // local of this call, but the delivery it serves is a row on
        // `pending_deliveries` that `resumePendingDeliveries` re-issues on the
        // same commit at every boot, and this Mac restarted the server 44 times
        // in 25.7 hours against a CI wait of 15-25 minutes. The attempt number
        // is the state GitHub keeps for us: above 1 the rerun was already asked,
        // and this run is what it produced.
        let asked = false;
        for (const { run: target, row } of rerunTargets.values()) {
          if (runAttempt(target) !== 1) continue;
          const again = await port.rerun(repo.value, target.id);
          if (again.ok) {
            rerunAwaited.push({ file: isRustRun(target) ? RUST_WORKFLOW : ciEvidenceWorkflow(row), attempt: runAttempt(target) });
            asked = true;
          } else rerunError = again.error;
        }
        if (asked) {
          rerunReadsLeft = errorsMax;
          await pause(pollMs);
          continue;
        }
      }
      const outcomes = open().map((check) => ({ check, outcome: readNow(check) }));
      for (const { check, outcome } of outcomes) {
        if (outcome.kind === "pending") {
          lastRun = outcome.run;
          noRun ||= !outcome.run;
          continue;
        }
        const verdict = deadEnd(check, outcome);
        settled.set(check, ciCheckRun(check, verdict, elapsed(), ctx, isUnitRow(check) ? await redLogRows(port, repo.value, verdict) : []));
      }
      // ONE RED ENDS THE ROUND, like the local commands (`review-checks.ts`:
      // sequential, stop at the first red). An actionable red used to be
      // delivered 60 minutes late because the loop kept waiting for the other
      // row's verdict, which changes nothing about what the person has to do.
      const red = checks.map((c) => settled.get(c)).find((r) => r && !r.ok && !r.notMeasured);
      if (red) {
        return notMeasured(`the round stopped at the first red (${red.name}), so this row was not waited for`,
          { ...ctx, run: run ?? lastRun });
      }
      // A row without a verdict is not final while its run is still going: the
      // rerun above reopens it when the run completes, so leaving now would be
      // the dead end again with every row closed.
      const mayStillRerun = unmeasured.some((c) => {
        const r = runOf(c);
        return !!r && r.status !== "completed";
      });
      if (open().length === 0 && !mayStillRerun) {
        const rows = checks.map((c) => settled.get(c)!);
        // A CARD DOES NOT SAY GREEN ON A COMMIT WHOSE CI IS RED (KANBAN-86).
        // Only the all-green close can lie this way: a red row or a row with no
        // verdict already keeps the card's verdict off `pass`.
        // Every run a row read counts, not only ci.yml's.
        let why: string | null = null;
        if (rows.every((r) => r.ok)) {
          why = runRedElsewhere(run, page.jobs);
          for (const other of page.runs) {
            const otherJobs = page.extra.get(other.id);
            if (!why && otherJobs && other !== run) why = runRedElsewhere(other, otherJobs);
          }
        }
        return why ? rows.map((r) => contradictedByItsRun(r, why)) : rows;
      }
    }
    const waited = now() - pushedAt;
    if (noRun && !conflictProbed && waited >= graceMs) {
      const state = await port.mergeState(repo.value, pr.value.number);
      // ONLY A CONCLUSIVE ANSWER SPENDS THE PROBE. `UNKNOWN` (GitHub is still
      // computing the merge) and a failed read used to disarm it just the same,
      // and with the single way this loop has of recognising a conflict burnt on
      // the first try what was left was 55 minutes of mute waiting.
      if (state.ok && (state.value === "CONFLICTING" || state.value === "MERGEABLE")) conflictProbed = true;
      if (state.ok && state.value === "CONFLICTING") {
        return notMeasured("the pull request conflicts with main, so no CI run starts", ctx);
      }
    }
    if (waited >= deadlineMs) {
      return notYet(`no CI verdict ${Math.round(deadlineMs / 60_000)} minutes after the push`, { ...ctx, run: lastRun });
    }
    await pause(pollMs);
  }
}

/** What the sweep actually did, for the receipt on the card. */
export type DraftCleanup = {
  /** The pull request that was closed, or null when there was none open - or when the caller asked not to close one. */
  pr: PullRequestRef | null;
  /** True only when origin still had the branch and it is gone now. */
  branchDeleted: boolean;
  /** Why a half of it did not happen. Never thrown: this is housekeeping, not a gate. */
  problems: string[];
};

export interface CloseCiDraftInput {
  cwd: string;
  branch: string;
  /** Posted as the closing comment on the pull request. Unused when `closePr` is false. */
  reason: string;
  /**
   * Whether the pull request is this function's to end.
   *
   * NO DEFAULT ON PURPOSE: the answer differs per door and getting it wrong is
   * visible on every card. `false` is for a branch whose commits are on their way
   * into `origin/main` - GitHub marks such a pull request MERGED by itself the
   * moment main is pushed (observed on #78, 17/09/2026, closed as MERGED a minute
   * after the land), and a `gh pr close` racing that push stamps it "Closed"
   * instead, on the ~32 cards that land in a week. `true` is for a branch that
   * will never land - a superseded approval, an archived card, a losing attempt -
   * where nothing else will ever close it.
   *
   * IT GOVERNS THE BRANCH TOO, and that is not a detail: deleting a head branch
   * is itself a way of closing the pull request, so `false` also means «do not
   * delete the branch until origin/main carries it».
   */
  closePr: boolean;
  /** Never delete the branch on origin, whatever `closePr` says: the reviewer asked for it to stay. */
  keepBranch?: boolean;
}

/**
 * Close the draft this module opened and delete its remote branch.
 *
 * WHY IT EXISTS. `awaitCiEvidence` opens a draft pull request for every delivery
 * that reaches review, and until 17/09/2026 nothing ever closed one: the four
 * `gh` calls of this file were `pr list`, `pr create`, `api .../runs|jobs` and
 * `pr view`, with no `pr close` and no `push --delete` anywhere in the tree. The
 * twin was already visible without the drafts - 41 `topics/*` branches on origin,
 * 39 of them already inside `main`, none ever deleted - and with 121 entries into
 * review in 7 days the drafts would pile up at the same rate.
 *
 * WHAT IT DOES NOT DO. It never merges and never marks a draft ready: the board
 * merges locally and a person publishes.
 *
 * WHY CLOSE BEFORE DELETING. GitHub closes a pull request itself when its head
 * branch is deleted. Delete first and the close arrives at a pull request that is
 * already closed: `openPullRequest` filters `--state open` and finds none, so
 * `reason` - the only line that says on GitHub why this branch ended - is never
 * posted, and the card's receipt loses the number too.
 *
 * THE BRANCH HALF DOES NOT NEED `gh`. `push --delete` is git against origin, so a
 * project whose `origin` is not GitHub (`port.repo` cannot name a repo) still
 * gets its branch deleted; only the pull-request half is skipped.
 */
export async function closeCiDraft(
  input: CloseCiDraftInput,
  deps: { port?: GithubPort } = {},
): Promise<DraftCleanup> {
  const port = deps.port ?? githubPort();
  const out: DraftCleanup = { pr: null, branchDeleted: false, problems: [] };
  const branch = input.branch.trim();
  if (!branch) return out;
  // A FLOOR ON AN ARGUMENT THIS FUNCTION DOES NOT CONTROL - not a fix for a row
  // anyone has seen: on the live DB `select count(*) from tasks where
  // delivery_branch='main'` is 0, because a card that runs in place records no
  // delivery branch at all. The branch reaching here comes from three different
  // places (the land result, the card's `delivery_branch`, the attempt rows),
  // deleting it on origin is the only move here the Mac cannot undo, and the
  // check is two string comparisons - so the integration branch and the branch
  // this checkout is sitting on are refused whatever the caller passed.
  if (branch === CI_BASE_BRANCH) {
    out.problems.push(`refused to touch ${CI_BASE_BRANCH}: that is the integration branch, not a delivery`);
    return out;
  }
  const here = await port.branch(input.cwd);
  if (here.ok && here.value === branch) {
    out.problems.push(`refused: the checkout ${input.cwd} is itself on ${branch}`);
    return out;
  }
  if (input.closePr) {
    const repo = await port.repo(input.cwd);
    if (!repo.ok) out.problems.push(repo.error);
    else {
      const open = await port.openPullRequest(input.cwd, repo.value, branch);
      if (!open.ok) out.problems.push(open.error);
      else if (open.value) {
        const closed = await port.closePullRequest(input.cwd, repo.value, open.value.number, input.reason);
        if (closed.ok) out.pr = open.value;
        else out.problems.push(closed.error);
      }
    }
  }
  if (input.keepBranch) return out;
  // KEEPING THE PULL REQUEST MEANS KEEPING THE BRANCH, and until this guard the
  // flag only moved WHO closed it. GitHub closes a pull request itself when its
  // head branch is deleted, and it closes it as CLOSED, not merged: measured on
  // this repo, #27 and #28 - never merged - read `closed` and `head_ref_deleted`
  // at the same second inside a burst of ten deletions, while #78, which really
  // landed, has `merged` 33 seconds BEFORE its branch went. The land door can
  // only produce the first order: `confirmLandedOnMain` re-reads the LOCAL main
  // and nothing in this server pushes main, so the delete always precedes the
  // human push. So `closePr: false` now waits for origin to carry the commit,
  // and a read that does not conclude keeps the branch too - deleting on origin
  // is the one move here the Mac cannot undo. The branch is not stranded: the
  // archive door sweeps the same card with `closePr: true`, by which time the
  // pull request is already MERGED and `--state open` finds nothing to close.
  if (!input.closePr) {
    const carried = await originCarries(port, input.cwd, branch);
    if (!carried.ok) { out.problems.push(carried.error); return out; }
    if (!carried.value) {
      out.problems.push(`kept \`${branch}\` on origin: origin/${CI_BASE_BRANCH} does not carry it yet, and deleting it now would close its pull request instead of letting GitHub mark it merged`);
      return out;
    }
  }
  const deleted = await port.deleteRemoteBranch(input.cwd, branch);
  if (!deleted.ok) out.problems.push(deleted.error);
  else out.branchDeleted = deleted.value === "deleted";
  return out;
}

/**
 * Does `origin/main` already carry what `origin/<branch>` points at?
 *
 * Both tips come from `ls-remote` - the question is about ORIGIN, and
 * `refs/remotes/origin/main` in this checkout is whatever the last fetch left.
 * The ancestry itself is local: the merge that landed is on local main, so
 * origin's older main tip is an object this clone has.
 */
async function originCarries(port: GithubPort, cwd: string, branch: string): Promise<Got<boolean>> {
  const head = await port.remoteHead(cwd, branch);
  if (!head.ok) return head;
  // Already gone from origin: there is no head branch left whose deletion could
  // close anything, and `deleteRemoteBranch` will read it as `absent`.
  if (!head.value) return { ok: true, value: true };
  const base = await port.remoteHead(cwd, CI_BASE_BRANCH);
  if (!base.ok) return base;
  if (!base.value) return { ok: false, error: `origin has no ${CI_BASE_BRANCH} to compare \`${branch}\` against` };
  return port.contains(cwd, head.value, base.value);
}
