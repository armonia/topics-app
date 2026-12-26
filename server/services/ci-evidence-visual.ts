/**
 * The visual workflow (`visual.yml`) as a verdict on the e2e row of a delivery.
 * Its jobs are not in ci.yml, so `ci-evidence.ts` reads them from here.
 */
import type { CiEvidence, GithubJob, GithubRun } from "./ci-evidence";

export const VISUAL_WORKFLOW = "visual.yml";

/** Subject of the commit `commit-baselines` writes on the card branch. */
const BASELINE_SUBJECT = "Baseline rifatte dalla CI";

/** What GitHub says of a commit, as far as this file asks. */
export interface CommitFacts { commit?: { message?: string }; parents?: Array<{ sha?: string }> }

/** True when the commit is the CI's regeneration made directly on top of `sha`. */
export function isBaselineCommit(facts: CommitFacts, sha: string): boolean {
  return facts.parents?.[0]?.sha === sha && !!facts.commit?.message?.startsWith(BASELINE_SUBJECT);
}

/** The branch head read after `commit-baselines`: the CI's commit, or null when it wrote none. */
export interface Regenerated { head: string | null }

/** Every pull request run of the visual workflow for `sha`, newest first. */
export function visualRuns(sha: string, runs: GithubRun[]): GithubRun[] {
  const config = `.github/workflows/${VISUAL_WORKFLOW}`;
  return runs.filter((r) => r.head_sha === sha && r.event === "pull_request" && (r.path === config || r.path.startsWith(`${config}@`)))
    .sort((a, b) => b.id - a.id);
}

/** The run that compared the screens of `sha`, with its jobs. */
function screensRun(sha: string, runs: GithubRun[], jobsOfRun: Map<number, GithubJob[]>) {
  // A `labeled` event makes a newer run with `screens` skipped: it must not hide the real one.
  const candidates = visualRuns(sha, runs);
  const run = candidates.find((r) => {
    const s = (jobsOfRun.get(r.id) ?? []).find((j) => j.name === "screens");
    return s && s.conclusion !== "skipped";
  }) ?? candidates[0];
  if (!run) return null;
  const jobs = jobsOfRun.get(run.id) ?? [];
  return { run, jobs, screens: jobs.find((j) => j.name === "screens") };
}

/** True when the screens of `sha` were red and its `commit-baselines` job ended well. */
export function baselinesCommitted(sha: string, runs: GithubRun[], jobsOfRun: Map<number, GithubJob[]>): boolean {
  const read = screensRun(sha, runs, jobsOfRun);
  return read?.screens?.conclusion === "failure"
    && read.jobs.some((j) => j.name === "commit-baselines" && j.conclusion === "success");
}

/**
 * A pull request whose `screens` job is red, or whose `regenerate` could not redo
 * the baselines ("a person looks"), is a red delivery: reading only ci.yml called
 * it green and woke a reviewer on it (card b5ee95ea, run 50779036948). No visual
 * run at all is no opinion, never a red.
 *
 * Regenerated baselines are waited for (card f6c69a57): the verdict is the one of
 * the screens on the CI's commit. `runs` and `jobsOfRun` must then carry its run.
 */
export function readVisualEvidence(sha: string, runs: GithubRun[], jobsOfRun: Map<number, GithubJob[]>, regenerated?: Regenerated): CiEvidence | null {
  const read = screensRun(sha, runs, jobsOfRun);
  if (!read) return null;
  const { run, jobs, screens } = read;
  const regenerate = jobs.find((j) => j.name === "regenerate");
  if (!screens) return run.status === "completed" ? null : { kind: "pending", run };
  if (screens.status !== "completed" || (regenerate && regenerate.status !== "completed")) return { kind: "pending", run };
  if (regenerate?.conclusion === "failure") return { kind: "fail", run, jobs: [screens, regenerate], failed: [regenerate] };
  if (screens.conclusion !== "failure") return null;
  const commit = jobs.find((j) => j.name === "commit-baselines");
  if (commit && commit.status !== "completed") return { kind: "pending", run };
  const red: CiEvidence = { kind: "fail", run, jobs: [screens], failed: [screens] };
  if (commit?.conclusion !== "success") return red;
  if (!regenerated) return { kind: "pending", run };
  // `commit-baselines` also exits 0 when it wrote nothing (no key, branch moved).
  if (!regenerated.head) return red;
  const redone = screensRun(regenerated.head, runs, jobsOfRun);
  if (!redone?.screens || redone.screens.status !== "completed") {
    if (redone?.run.status !== "completed") return { kind: "pending", run };
    return { kind: "notMeasured", run: redone.run, reason: "the visual run of the regenerated baselines ended without comparing the screens" };
  }
  if (redone.screens.conclusion === "failure") return { kind: "fail", run: redone.run, jobs: [redone.screens], failed: [redone.screens] };
  if (redone.screens.conclusion !== "success") {
    return { kind: "notMeasured", run: redone.run, reason: `the screens of the regenerated baselines concluded ${redone.screens.conclusion}` };
  }
  return {
    kind: "notMeasured",
    redoneOn: regenerated.head,
    run: redone.run,
    reason: `the CI regenerated the screen baselines (${regenerated.head.slice(0, 8)}) and they compare green: `
      + "run `git pull --ff-only`, then deliver again so the review holds them",
  };
}
