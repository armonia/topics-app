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
 *   - a red only the infrastructure carries (set-up steps, a lost runner, a time limit) or nothing names is
 *     the environment's: the board does not touch the branch.
 *
 * One exception to "a red of its own is never re-armed": on 22/12 one group landed in three hours, the
 * others going red on timing tests their pull requests never touched. A red that names only such tests,
 * on a pull request whose own CI is green, goes back in the queue ONCE; the second red is the card's.
 * The queue drops a red group and deletes its ref, so "re-running the failed jobs" means a new group.
 *
 * `unit`, `check` and `verdict` only add up other jobs: when a job under them is red they carry no blame
 * of their own. The 20/12 group of #4837 (run 50617962556) went back to its agent as the card's red on
 * "Every shard green" while the unit shards had lost their runner. A fall the jobs below show to be the
 * infrastructure's goes back in the queue on the same once-per-head turn as a suspected flake.
 */
import type { GithubJob, Got } from "./ci-evidence";
import type { QueueRedVerdict } from "./ci-queue-red-hold";
import { MAX_HOLD_HOURS } from "../../shared/ci-quarantine";

/** The runner's own steps: what fails there fails for every pull request, not for this one. */
const SETUP_STEP = /^(set up job|complete job|post .+|initialize containers|stop containers|run actions\/(checkout|setup-[\w-]+|cache)\b.*|checkout( repo(sitory)?)?|set ?up (node|bun|python|go|java|rust|pnpm|node\.?js)\b.*|setup[- ](node|bun|python|go|java|rust|pnpm)\b.*)$/i;

export const isSetupStep = (name: string): boolean => SETUP_STEP.test(name.trim());

/** The first step of a job that did not finish green: failed, cancelled, or still hanging. */
export function stuckStep(job: GithubJob): { name: string; how: string } | null {
  const s = job.steps?.find((st) => (st.status !== "completed") || (st.conclusion !== null && st.conclusion !== "success" && st.conclusion !== "skipped"));
  return s ? { name: s.name, how: s.status !== "completed" ? s.status : (s.conclusion ?? "no conclusion") } : null;
}

export type EjectionVerdict =
  /** A job failed at a step of the code being merged: the agent has something to fix. */
  | { kind: "own"; job: GithubJob; step: string }
  /** Red on tests the pull request never touched, its own CI green, first time: back in the queue once. */
  | { kind: "retry"; job: GithubJob; step: string; tests: string[] }
  /** Only the infrastructure broke, or no job says where: nothing points at the card. `proven`: a job shows the breakage. */
  | { kind: "environmental"; why: string; proven: boolean };

/** What it takes to suspect a flaky test; without it every red of the code is the card's. */
export interface FlakeFacts {
  /** Test files the failed logs name. */
  failedTests: readonly string[];
  /** Files the pull request changes. */
  touched: readonly string[];
  greenOnPr: boolean;
  /** This head already left the queue for failed checks before. */
  earlierRed: boolean;
}

/** A failed test in the summary of a sharded runner or of Playwright: the mark, then the file. */
const FAILED_TEST = /[✗✘]\s.*?((?:[\w.@-]+\/)+[\w.@-]+\.(?:test|spec)\.[cm]?[tj]sx?)/g;

export const failedTestFiles = (log: string): string[] => [...new Set([...log.matchAll(FAILED_TEST)].map((m) => m[1]!))];

/** The jobs of ci.yml that sum up others, each with the step that reports their result. */
const SUMMARY_STEPS: Record<string, RegExp> = {
  unit: /^Every shard green$/,
  check: /^(Unit \+ integration tests|Gates \(.*\))$/,
  verdict: /^Red when a blocking job failed/,
};

const isGreen = (job: GithubJob): boolean => job.conclusion === "success" || job.conclusion === "skipped";

const isSummaryRed = (job: GithubJob, step: string): boolean => SUMMARY_STEPS[job.name]?.test(step) ?? false;

/** The rule, pure: the merge group's jobs in, whose red it is out. */
export function classifyEjection(jobs: readonly GithubJob[], flake?: FlakeFacts): EjectionVerdict {
  const env: string[] = [];
  // A summary is judged on its own only when nothing else in the run explains it.
  const explained = jobs.some((j) => !isGreen(j) && !(j.name in SUMMARY_STEPS));
  for (const job of jobs) {
    if (isGreen(job)) continue;
    const step = stuckStep(job);
    if (explained && job.name in SUMMARY_STEPS && (!step || isSummaryRed(job, step.name) || job.conclusion !== "failure")) continue;
    // A step left unfinished under a failed job is a lost runner: a step the code broke concludes.
    const concluded = step?.how === "failure" || step?.how === "timed_out";
    if (job.conclusion === "failure" && step && concluded && !isSetupStep(step.name)) {
      const unrelated = flake && !flake.earlierRed && flake.greenOnPr && flake.failedTests.length > 0
        && flake.failedTests.every((f) => !flake.touched.includes(f));
      return unrelated
        ? { kind: "retry", job, step: step.name, tests: [...flake.failedTests] }
        : { kind: "own", job, step: step.name };
    }
    if (step && isSetupStep(step.name)) env.push(`job ${job.name} at the step "${step.name}" (${step.how})`);
    // Cancelled or timed out, or failed with no step of its own: the runner ended it, not the code.
    else if (job.conclusion === "cancelled" || job.conclusion === "timed_out") env.push(`job ${job.name} (${job.conclusion})`);
    else if (job.conclusion === "failure") env.push(`job ${job.name} (runner lost)`);
  }
  return env.length
    ? { kind: "environmental", why: env.join(", "), proven: true }
    : { kind: "environmental", why: "no job of the merge group names a step of the code", proven: false };
}

/** What the merge group run of an ejection holds: its jobs and, on demand, a job's failed log. */
export interface EjectionEvidence {
  run: { id: number; html_url: string } | null;
  jobs: GithubJob[];
  log: (jobId: number) => Promise<string | null>;
  /** The pull request's changed files and whether its own CI is green on `head`. */
  pullRequest?: (head: string) => Promise<Got<{ touched: string[]; green: boolean }>>;
}

export type EjectionEvidenceReader = (cwd: string, repo: string, pr: number, ejectedAt: string | null) => Promise<Got<EjectionEvidence>>;

/** A merge group branch of `pr`: `gh-readonly-queue/<base>/pr-<n>-<sha>`. */
const groupOf = (pr: number) => new RegExp(`^gh-readonly-queue/.+/pr-${pr}-[0-9a-f]+$`);

const LOG_LINES = 60;

/** Pages of 100 merge_group runs read before giving up on the group. */
const EJECTION_RUN_PAGES = 5;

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
    const before = ejectedAt ? Date.parse(ejectedAt) : Number.POSITIVE_INFINITY;
    // A busy queue pushes the group out of the newest 100 runs: page until it shows up.
    let mine: Run | undefined;
    for (let page = 1; page <= EJECTION_RUN_PAGES; page++) {
      const runs = await json<{ workflow_runs?: Run[] }>(["gh", "api", `repos/${repo}/actions/runs?event=merge_group&per_page=100&page=${page}`], cwd);
      if (!runs.ok) return runs;
      const all = runs.value.workflow_runs ?? [];
      const found = all
        .filter((r) => groupOf(pr).test(r.head_branch) && Date.parse(r.created_at) <= before)
        .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at))[0];
      if (found) { mine = found; break; }
      if (all.length < 100) break; // a short page is the last one
    }
    const log = async (jobId: number) => {
      const r = await run(["gh", "run", "view", "--job", String(jobId), "--log-failed", "-R", repo], cwd);
      return r.code === 0 ? r.out.trimEnd().split("\n").slice(-LOG_LINES).join("\n") : null;
    };
    const pullRequest = async (head: string): Promise<Got<{ touched: string[]; green: boolean }>> => {
      // `--jq` prints one name per line across all pages; a renamed file counts under both names.
      const files = await run(["gh", "api", `repos/${repo}/pulls/${pr}/files?per_page=100`, "--paginate", "--jq", ".[] | .filename, (.previous_filename // empty)"], cwd);
      if (files.code !== 0) return { ok: false, error: `the files of PR #${pr} cannot be read: ${(files.err || files.out).trim().slice(0, 200)}` };
      type Check = { status: string; conclusion: string | null };
      const checks = await json<{ total_count?: number; check_runs?: Check[] }>(["gh", "api", `repos/${repo}/commits/${head}/check-runs?per_page=100`], cwd);
      if (!checks.ok) return checks;
      const all = checks.value.check_runs ?? [];
      // A list cut at 100 is not proof of green.
      const green = all.length >= (checks.value.total_count ?? 0) && all.some((c) => c.conclusion === "success")
        && all.every((c) => c.status === "completed" && c.conclusion !== "failure" && c.conclusion !== "timed_out");
      return { ok: true, value: { touched: files.out.split("\n").filter(Boolean), green } };
    };
    if (!mine) return { ok: true, value: { run: null, jobs: [], log } };
    const jobs = await json<{ jobs?: GithubJob[] }>(["gh", "api", `repos/${repo}/actions/runs/${mine.id}/jobs?per_page=100`], cwd);
    if (!jobs.ok) return jobs;
    return { ok: true, value: { run: { id: mine.id, html_url: mine.html_url }, jobs: jobs.value.jobs ?? [], log, pullRequest } };
  };
}

/** How to put a pull request back in the queue, and whether this head already had its turn. */
export interface EjectionRetry {
  earlierRed: boolean;
  /** `later`: GitHub has no answer yet, ask again on the next round. */
  enqueue: (pr: number, head: string) => Promise<Got<string> & { later?: boolean }>;
}

/** The facts for a flake, read only when a retry is still possible; `undefined` = judge as before. */
async function flakeFacts(evidence: EjectionEvidence, head: string): Promise<FlakeFacts | undefined> {
  if (!evidence.pullRequest) return undefined;
  const logs = await Promise.all(evidence.jobs.filter((j) => j.conclusion === "failure").map((j) => evidence.log(j.id).catch(() => null)));
  const failedTests = failedTestFiles(logs.join("\n"));
  if (!failedTests.length) return undefined;
  const pull = await evidence.pullRequest(head).catch(() => null);
  if (!pull?.ok) return undefined;
  return { failedTests, touched: pull.value.touched, greenOnPr: pull.value.green, earlierRed: false };
}

/** What the board does with an ejected pull request whose head is still the branch's tip: a re-arm only for a first flake. */
export type EjectionDecision =
  | { code: "merge-queue-ejected-red"; reason: string }
  | { code: "pull-request-waiting-ci"; reason: string; /** A sentence for the card thread when the board put the pull request back in the queue. */ note?: string };

/** From a failed_checks ejection to a decision. A suspected flake and a proven infrastructure fall share one turn per head. */
export async function decideEjection(
  evidence: Got<EjectionEvidence>, pr: number, head: string, repo: string, retry?: EjectionRetry,
  queueRed?: (runId: number) => Promise<QueueRedVerdict>,
): Promise<EjectionDecision> {
  // A red the queue saw on other pull requests too (`ci-queue-red-hold.ts`) comes before the card's turns.
  const known: QueueRedVerdict = queueRed && evidence.ok && evidence.value.run
    ? await queueRed(evidence.value.run.id).catch((): QueueRedVerdict => ({ kind: "none" }))
    : { kind: "none" };
  const decision = await decideWith(known, evidence, pr, head, repo, retry);
  if (known.kind !== "expired") return decision;
  // The wait is over and the card is judged like any other: whoever reads it is told why.
  const late = `La PR #${pr} ha aspettato oltre ${MAX_HOLD_HOURS} ore la cura di ${known.tests.join(", ")}, che non è su main: l'attesa è scaduta. `;
  return decision.code === "pull-request-waiting-ci" && decision.note
    ? { ...decision, reason: late + decision.reason, note: late + decision.note }
    : { ...decision, reason: late + decision.reason };
}

async function decideWith(
  known: QueueRedVerdict, evidence: Got<EjectionEvidence>, pr: number, head: string, repo: string, retry?: EjectionRetry,
): Promise<EjectionDecision> {
  const commit = head.slice(0, 10);
  if (!evidence.ok) {
    return { code: "pull-request-waiting-ci", reason: `PR #${pr} uscita dalla merge queue, ma i job del gruppo di merge non si leggono (${evidence.error.slice(0, 160)}): niente riallineamento, push né riarmo, si riprova al giro successivo` };
  }
  if (known.kind === "hold") {
    return { code: "pull-request-waiting-ci", reason: `PR #${pr} ferma: il gruppo di merge è caduto su un rosso già visto su altre PR (${known.tests.join(", ")}), che ha la sua card di cura. La card resta approvata e la PR rientra quando la cura è su main` };
  }
  if (known.kind === "cured" && retry) {
    const put = await retry.enqueue(pr, head).catch((e: unknown) => ({ ok: false as const, error: String(e), later: false }));
    if (put.ok) {
      return {
        code: "pull-request-waiting-ci",
        reason: `PR #${pr} rimessa nella merge queue: la cura di ${known.tests.join(", ")} è su main, decide il nuovo gruppo di merge`,
        note: `La PR #${pr} era ferma per il rosso di ${known.tests.join(", ")}: la cura è su main, rimessa in coda.`,
      };
    }
    if (put.later) return { code: "pull-request-waiting-ci", reason: `PR #${pr} da rimettere nella merge queue (${put.error.slice(0, 160)}): si riprova al giro successivo` };
  }
  const facts = retry && !retry.earlierRed ? await flakeFacts(evidence.value, head) : undefined;
  let verdict = classifyEjection(evidence.value.jobs, facts);
  const runUrl = evidence.value.run ? `\nrun: ${evidence.value.run.html_url}` : "";
  if (verdict.kind === "retry") {
    const tests = verdict.tests.join(", ");
    const put = await retry!.enqueue(pr, head).catch((e: unknown) => ({ ok: false as const, error: String(e), later: false }));
    if (put.ok) {
      return {
        code: "pull-request-waiting-ci",
        reason: `PR #${pr} rimessa nella merge queue: il rosso è su test che la PR non tocca (${tests}), decide il nuovo gruppo di merge`,
        note: `La PR #${pr} era uscita dalla merge queue per un rosso su test che non tocca (${tests}), con la CI della PR verde: rimessa in coda una sola volta. Al secondo rosso la card torna indietro.${runUrl}`,
      };
    }
    if (put.later) return { code: "pull-request-waiting-ci", reason: `PR #${pr} da rimettere nella merge queue (${put.error.slice(0, 160)}): si riprova al giro successivo` };
    verdict = { kind: "own", job: verdict.job, step: verdict.step };
  }
  if (verdict.kind === "environmental" && verdict.proven && retry && !retry.earlierRed) {
    const put = await retry.enqueue(pr, head).catch((e: unknown) => ({ ok: false as const, error: String(e), later: false }));
    if (put.ok) {
      return {
        code: "pull-request-waiting-ci",
        reason: `PR #${pr} rimessa nella merge queue: il gruppo era caduto per l'infrastruttura (${verdict.why}), decide il nuovo gruppo di merge`,
        note: `La PR #${pr} era uscita dalla merge queue per un guasto dell'infrastruttura (${verdict.why}): rimessa in coda una sola volta.${runUrl}`,
      };
    }
    if (put.later) return { code: "pull-request-waiting-ci", reason: `PR #${pr} da rimettere nella merge queue (${put.error.slice(0, 160)}): si riprova al giro successivo` };
  }
  if (verdict.kind === "own") {
    if (known.kind === "unread") {
      return { code: "pull-request-waiting-ci", reason: `PR #${pr} uscita dalla merge queue: la CI non ha ancora letto il gruppo per dire se il rosso è anche di altre PR, si riprova al giro successivo` };
    }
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
  return {
    code: "pull-request-waiting-ci",
    reason: `PR #${pr} tolta dalla merge queue per un rosso ambientale (${verdict.why}): niente riallineamento, push né riarmo da parte della board${runUrl}`,
  };
}
