/**
 * A PULL REQUEST THE MERGE QUEUE THREW OUT: WHOSE RED WAS IT?
 *
 * 19/12, 00:27: GitHub removed PR #4143 (card 468346c5) from the queue for failed_checks, because
 * `check:demo` was red: the PR on top of main breaks the landing demo. At 00:29 the board merged main
 * into the branch (new head c13c8c5ce1) and at 00:30 it put it back in the queue, 21st, without the
 * agent ever hearing of it. At the head of the queue it would have broken every group behind it again.
 *
 * `reason: failed_checks` alone does not say whose red it is: #4327 and #4218 carried the same reason
 * for a `Setup Node` step that hung on the runner. So the jobs of the merge group run decide:
 *   - a job that failed at a step of its own (not the runner's set-up) is the card's red: no realign,
 *     no push, no re-arm, and the card goes back to its agent with the job and its log;
 *   - a red that only the set-up steps carry (or nothing names) is the environment's: nothing points at the
 *     card: the board does not touch the branch and does not re-arm either (`requeueDequeued` does).
 */
import type { GithubJob, Got } from "./ci-evidence";

/** The runner's own steps: what fails there fails for every pull request, not for this one. */
const SETUP_STEP = /^(set up job|complete job|post .+|initialize containers|stop containers|run actions\/(checkout|setup-[\w-]+|cache)\b.*|checkout( repo(sitory)?)?|set ?up (node|bun|python|go|java|rust|pnpm|node\.?js)\b.*|setup[- ](node|bun|python|go|java|rust|pnpm)\b.*)$/i;

export const isSetupStep = (name: string): boolean => SETUP_STEP.test(name.trim());

/** The first step of a job that did not finish green: failed, cancelled, or still hanging. */
function stuckStep(job: GithubJob): { name: string; how: string } | null {
  const s = job.steps?.find((st) => (st.status !== "completed") || (st.conclusion !== null && st.conclusion !== "success" && st.conclusion !== "skipped"));
  return s ? { name: s.name, how: s.status !== "completed" ? s.status : (s.conclusion ?? "no conclusion") } : null;
}

export type EjectionVerdict =
  /** A leaf job failed at a step of the code being merged: the agent has something to fix. */
  | { kind: "own"; job: GithubJob; step: string }
  /** Only the infrastructure broke (runner set-up, lost runner, timeout, cancel): nothing points at the card. */
  | { kind: "environmental"; why: string };

/**
 * Jobs that only collect the result of other jobs (`needs:`): `unit` ("Every shard green"), `check`, `verdict`.
 * They are red because a leaf job upstream was, so they never carry the blame: the leaf does.
 * The 20/12 group of #4837 (run 50617962556) went back to the agent as `own unit Every shard green`
 * while the shards had only lost their runner.
 */
const AGGREGATOR_JOB = /^(unit|check|verdict|inherited verdict)$/i;

export const isAggregatorJob = (name: string): boolean => AGGREGATOR_JOB.test(name.trim());

/** Why a leaf job is red for a reason that is not the code, or null when it may be the code's. */
function infraCause(job: GithubJob, step: { name: string; how: string } | null): string | null {
  if (job.conclusion === "cancelled") return `job ${job.name} cancelled (time limit, runner or superseded run)`;
  if (job.conclusion === "timed_out") return `job ${job.name} timed out`;
  if (step && isSetupStep(step.name)) return `job ${job.name} at the step "${step.name}" (${step.how})`;
  // A failed job with no failing step never ran its code to a verdict: the runner lost communication with the server.
  if (job.conclusion === "failure" && !step) return `job ${job.name} failed without a failing step (runner lost)`;
  return null;
}

/** The rule, pure: the merge group's jobs in, whose red it is out. */
export function classifyEjection(jobs: readonly GithubJob[]): EjectionVerdict {
  const env: string[] = [];
  for (const job of jobs) {
    if (job.conclusion === "success" || job.conclusion === "skipped") continue;
    const step = stuckStep(job);
    if (isAggregatorJob(job.name)) {
      // Never the card's, but a hung runner set-up is still the environment's, whatever job carries it.
      if (step && isSetupStep(step.name)) env.push(`job ${job.name} at the step "${step.name}" (${step.how})`);
      continue;
    }
    if (job.conclusion === "failure" && step && !isSetupStep(step.name)) return { kind: "own", job, step: step.name };
    const cause = infraCause(job, step);
    if (cause) env.push(cause);
  }
  return { kind: "environmental", why: env.length ? env.join(", ") : "no job of the merge group names a step of the code" };
}

/** What the merge group run of an ejection holds: its jobs and, on demand, a job's failed log. */
export interface EjectionEvidence {
  run: { id: number; html_url: string } | null;
  jobs: GithubJob[];
  log: (jobId: number) => Promise<string | null>;
}

export type EjectionEvidenceReader = (cwd: string, repo: string, pr: number, ejectedAt: string | null) => Promise<Got<EjectionEvidence>>;

/** A merge group branch of `pr`: `gh-readonly-queue/<base>/pr-<n>-<sha>`. */
const groupOf = (pr: number) => new RegExp(`^gh-readonly-queue/.+/pr-${pr}-[0-9a-f]+$`);

const LOG_LINES = 60;

/**
 * The newest merge group run of `pr` started before the ejection, read through `gh`. A run or job
 * list that cannot be read is `ok: false` (retry later), never "nothing red".
 */
export function ghEjectionEvidence(run: (argv: string[], cwd: string) => Promise<{ code: number; out: string; err: string }>): EjectionEvidenceReader {
  const json = async <T>(argv: string[], cwd: string): Promise<Got<T>> => {
    const r = await run(argv, cwd);
    if (r.code !== 0) return { ok: false, error: `${argv.slice(0, 3).join(" ")} exited ${r.code}: ${(r.err || r.out).trim().slice(0, 300)}` };
    try { return { ok: true, value: JSON.parse(r.out) as T }; } catch (e) { return { ok: false, error: `unreadable answer: ${String(e)}` }; }
  };
  return async (cwd, repo, pr, ejectedAt) => {
    type Run = { id: number; html_url: string; head_branch: string; created_at: string };
    const runs = await json<{ workflow_runs?: Run[] }>(["gh", "api", `repos/${repo}/actions/runs?event=merge_group&per_page=100`], cwd);
    if (!runs.ok) return runs;
    const before = ejectedAt ? Date.parse(ejectedAt) : Number.POSITIVE_INFINITY;
    const mine = (runs.value.workflow_runs ?? [])
      .filter((r) => groupOf(pr).test(r.head_branch) && Date.parse(r.created_at) <= before)
      .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at))[0];
    const log = async (jobId: number) => {
      const r = await run(["gh", "run", "view", "--job", String(jobId), "--log-failed", "-R", repo], cwd);
      return r.code === 0 ? r.out.trimEnd().split("\n").slice(-LOG_LINES).join("\n") : null;
    };
    if (!mine) return { ok: true, value: { run: null, jobs: [], log } };
    const jobs = await json<{ jobs?: GithubJob[] }>(["gh", "api", `repos/${repo}/actions/runs/${mine.id}/jobs?per_page=100`], cwd);
    if (!jobs.ok) return jobs;
    return { ok: true, value: { run: { id: mine.id, html_url: mine.html_url }, jobs: jobs.value.jobs ?? [], log } };
  };
}

/** What the board does with an ejected pull request whose head is still the branch's tip: never a re-arm. */
export type EjectionDecision =
  | { code: "merge-queue-ejected-red"; reason: string }
  | { code: "pull-request-waiting-ci"; reason: string }
  /** Only the infrastructure broke and the head was not put back yet: the land goes on to `requeueDequeued`, without realign. */
  | { code: "merge-queue-requeue"; reason: string };

/** From a failed_checks ejection to a decision. Re-queueing (once per head) is `requeueDequeued`'s, reached through `merge-queue-requeue`. */
export async function decideEjection(
  evidence: Got<EjectionEvidence>, pr: number, head: string, repo: string, canRequeue = true,
): Promise<EjectionDecision> {
  const commit = head.slice(0, 10);
  if (!evidence.ok) {
    return { code: "pull-request-waiting-ci", reason: `PR #${pr} uscita dalla merge queue, ma i job del gruppo di merge non si leggono (${evidence.error.slice(0, 160)}): niente riallineamento, push né riarmo, si riprova al giro successivo` };
  }
  const verdict = classifyEjection(evidence.value.jobs);
  const runUrl = evidence.value.run ? `\nrun: ${evidence.value.run.html_url}` : "";
  if (verdict.kind === "own") {
    const { job, step } = verdict;
    const log = await evidence.value.log(job.id).catch(() => null);
    return {
      code: "merge-queue-ejected-red",
      reason:
        `GitHub ha tolto la PR #${pr} dalla merge queue per failed_checks: il job ${job.name} è rosso allo step "${step}" sul commit ${commit} messo sopra main. ` +
        `La board non la rimette in coda: correggi il ramo, poi rimetti in review.${runUrl}${job.html_url ? `\njob: ${job.html_url}` : ""}` +
        `\nlog: gh run view --job ${job.id} --log-failed -R ${repo}` +
        (log ? `\n--- ultime righe del log di ${job.name} ---\n${log}` : ""),
    };
  }
  if (canRequeue) {
    return { code: "merge-queue-requeue", reason: `PR #${pr} tolta dalla merge queue per un rosso ambientale (${verdict.why}): rimessa in coda una sola volta dal land, senza riallineamento né push${runUrl}` };
  }
  return {
    code: "pull-request-waiting-ci",
    reason: `PR #${pr} tolta dalla merge queue per un rosso ambientale (${verdict.why}): niente riallineamento, push né riarmo da parte della board${runUrl}`,
  };
}
