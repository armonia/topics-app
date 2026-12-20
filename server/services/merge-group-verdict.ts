/**
 * WHY THE MERGE QUEUE THREW A PULL REQUEST OUT: THE RUNNERS, OR THE CARD.
 *
 * A pull request leaves GitHub's merge queue unmerged with the same reason
 * (`failed_checks`) whether the merge group's CI broke on the runners or on the
 * card's own code: #4143 went red on its own `check:demo`, #4327 and #4218 on a
 * Setup Node that hung, and the head of all three was green. So the head alone
 * cannot tell them apart; the jobs of the group's `merge_group` run can.
 *
 * Only a group whose failed jobs are ALL the runners' (cancelled, timed out, a
 * Setup Node or "Set up job" step that broke, a runner lost mid-job with no step
 * of its own failed) goes back in the queue. One job failed on a gate or a test
 * is the card's red: the land fails and the card goes back to its agent with the
 * job, the step and the tail of its log. No run found, or a red no job explains:
 * the land fails as before and a person reads why.
 *
 * Pure: the jobs come in through the port, the verdict and the text go out.
 */
import type { GithubJob } from "./ci-evidence";
import { isAggregatorJob } from "./merge-queue-ejection";

/** The completed `merge_group` run(s) of the pull request's latest group, and their jobs. */
export type MergeGroupRun = { url: string; sha: string; jobs: GithubJob[] };

export type GroupFailure = { job: GithubJob; step: string | null };

export type GroupVerdict =
  /** Every failed job is the runners': the group says nothing about the card. */
  | { kind: "infra"; why: string }
  /** At least one job failed on a step of its own (a gate, a test): the card's red. */
  | { kind: "own"; failed: GroupFailure[] }
  /** Red with no failed job to read: nobody can say whose. */
  | { kind: "unknown"; why: string };

/** The jobs that only add up the others: red because a needed job was, never on their own account while one is. */
const isAggregate = (job: GithubJob): boolean => isAggregatorJob(job.name);
const isPureVerdict = (job: GithubJob): boolean => AGGREGATE_VERDICTS.has(job.name);
const AGGREGATE_VERDICTS = new Set(["verdict", "inherited verdict"]);
const NOT_FAILED = new Set(["success", "skipped", "neutral"]);
/** A job the runner ended, not the code. */
const RUNNER_CONCLUSIONS = new Set(["cancelled", "timed_out"]);
/** Steps that only provision the machine: their failure is the runner's or the network's, never the card's. */
const RUNNER_STEP = /^(set ?up node\b|set up job$|run actions\/setup-node@)/i;

const failedStep = (job: GithubJob): string | null =>
  job.steps?.find((s) => s.conclusion === "failure" || s.conclusion === "timed_out")?.name ?? null;

/** Whose is the red of a merge group, read from its jobs. */
export function classifyMergeGroup(jobs: GithubJob[]): GroupVerdict {
  const failed = jobs.filter((j) => j.status === "completed" && j.conclusion && !NOT_FAILED.has(j.conclusion));
  // The aggregate job is red because of the others: judge the others, and it alone only when it is all there is.
  const own = failed.filter((j) => !isAggregate(j));
  // Only aggregators left: a `check` or `unit` still has a step to read, the pure verdict is the last resort.
  const aggregators = failed.filter((j) => !isPureVerdict(j));
  const judged = own.length ? own : aggregators.length ? aggregators : failed;
  if (!judged.length) return { kind: "unknown", why: "il run del gruppo è rosso ma nessun job risulta fallito" };
  const red: GroupFailure[] = [];
  const runner: string[] = [];
  for (const job of judged) {
    const step = failedStep(job);
    if (RUNNER_CONCLUSIONS.has(String(job.conclusion))) runner.push(`${job.name} (${job.conclusion})`);
    else if (step && RUNNER_STEP.test(step)) runner.push(`${job.name} allo step "${step}"`);
    // Failed with no step of its own failed: the runner went away mid-job.
    else if (!step) runner.push(`${job.name} (runner perso)`);
    else red.push({ job, step });
  }
  if (red.length) return { kind: "own", failed: red };
  return { kind: "infra", why: runner.join(", ") };
}

/** The land's reason when the group is the card's red: which job, which step, where the log is, and its tail. */
export function groupRedReport(pr: number, run: MergeGroupRun, failed: GroupFailure[], logTail: string | null): string {
  const jobs = failed.map(({ job, step }) => `- job \`${job.name}\` allo step "${step}"${job.html_url ? `: ${job.html_url}` : ""}`).join("\n");
  const tail = logTail ? `\n\nUltime righe del log di \`${failed[0]!.job.name}\`:\n\`\`\`\n${logTail}\n\`\`\`` : "";
  return `la merge queue ha scartato la PR #${pr}: il gruppo (${run.sha.slice(0, 9)}, ${run.url}) è rosso su un job della card, non sui runner:\n${jobs}${tail}`;
}

/** What the agent does when the merge group went red on its own job. */
export const MERGE_GROUP_RED_INSTRUCTION =
  "La merge queue ha scartato la tua PR: la CI del gruppo è rossa su un job tuo (un gate o un test), non per un " +
  "guasto dei runner. Qui sotto trovi job, step, link e coda del log. Riproduci il rosso nel tuo worktree, correggi " +
  "sul tuo ramo, committa, poi rimetti in review con update_task(status=\"review\"). Resta vietato toccare main.";

/** The last lines of a job log, without GitHub's timestamps, short enough for a card. */
export function logTail(log: string, lines = 30, chars = 2_000): string {
  const kept = log.replace(/\r\n/g, "\n").split("\n")
    .map((l) => l.replace(/^\uFEFF?\d{4}-\d\d-\d\dT[\d:.]+Z ?/, "").trimEnd())
    .filter((l) => l.trim() !== "")
    .slice(-lines).join("\n");
  return kept.length > chars ? kept.slice(-chars) : kept;
}
