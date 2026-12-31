/**
 * WHAT THE MERGE QUEUE ALREADY KNOWS ABOUT THE CARD BEING APPROVED.
 *
 * A pull request's CI runs no e2e: the whole suite runs in the merge group. So a person approving reads
 * "all checks green" on a branch that already fell there. Card d9569283 (PR #4965, 21-22/12) was
 * approved three times while the same specs broke four groups in a row.
 *
 * Two questions, asked of GitHub at approval time:
 *   - did the newest merge group with a verdict go red on the code (`classifyEjection`), and does the
 *     pull request still carry what that group tested? Green clears, a fall of the infrastructure says
 *     nothing and the one before it is read. The CONTENT is compared, never the head sha: a realign or a
 *     rebase changes the sha and fixes nothing (every head of #4965 was new, its broken file was not);
 *   - does the pull request touch `client/src` while its own CI skipped the e2e? Then say so.
 *
 * GitHub silent or unreadable never holds an approval: the queue still tests before main moves.
 */
import type { GithubJob, Got } from "./github-types";
import { classifyEjection } from "./merge-queue-ejection";

type Spawn = (argv: string[], cwd: string) => Promise<{ code: number; out: string; err: string }>;

export interface ApprovalCiPorts {
  run: Spawn;
  /** `owner/name` of the checkout's origin. */
  repo: (cwd: string) => Promise<Got<string>>;
}

export interface FailedTest { file: string; title: string | null }

export interface MergeGroupRed {
  pr: number;
  url: string;
  job: string;
  step: string;
  /** Empty when the logs name no test (a typecheck, a gate). */
  tests: FailedTest[];
}

export interface ApprovalCi {
  red: MergeGroupRed | null;
  /** The pull request touches `client/src` and its own CI skipped the e2e. */
  e2eSkippedPr: number | null;
}

const TEST_FILE = String.raw`(?:[\w.@-]+\/)+[\w.@-]+\.(?:test|spec)\.[cm]?[tj]sx?`;
/** A line of `gh run view --log-failed`: job, step, timestamp, then the message. */
const LOG_PREFIX = /^(?:[^\t]*\t[^\t]*\t)?\uFEFF?(?:\d{4}-\d\d-\d\dT[\d:.]+Z ?)?/;
const SUMMARY_HEAD = /^\s*\d+ (failed|flaky|passed|skipped|interrupted|did not run)\b/;
const SUMMARY_ENTRY = new RegExp(String.raw`^\s+\[[\w-]+\] › (${TEST_FILE}):\d+:\d+ › (.*?)\s*$`);
const UNIT_FAILURE = new RegExp(String.raw`✗\s+(${TEST_FILE}) › (.*?)\s*$`);
const ANY_MARK = new RegExp(String.raw`[✗✘]\s.*?(${TEST_FILE})`);

/**
 * The failed tests a job log names. Playwright's closing "N failed" block is the list that counts (a ✘
 * line may be a retry that later passed); the sharded unit runner marks them with ✗. A log cut before
 * any of the two falls back to every marked file.
 */
export function failedTestsOf(log: string): FailedTest[] {
  const found = new Map<string, FailedTest>();
  const add = (file: string, title: string | null) => found.set(`${file}\n${title ?? ""}`, { file, title });
  const marked = new Set<string>();
  // Two Playwright processes share a shard's log, each line tagged `[p1]`/`[p2]`.
  const section = new Map<string, string>();
  for (const line of log.split("\n")) {
    let body = line.replace(/\r$/, "").replace(LOG_PREFIX, "");
    const proc = /^\[p\d+\] /.exec(body)?.[0] ?? "";
    body = body.slice(proc.length);
    const head = SUMMARY_HEAD.exec(body);
    if (head) { section.set(proc, head[1]!); continue; }
    const entry = SUMMARY_ENTRY.exec(body);
    if (entry && section.has(proc)) {
      if (section.get(proc) === "failed") add(entry[1]!, entry[2]!.replace(/[\s─]+$/, ""));
      continue;
    }
    section.delete(proc);
    const unit = UNIT_FAILURE.exec(body);
    if (unit) add(unit[1]!, unit[2]!);
    const mark = ANY_MARK.exec(body);
    if (mark) marked.add(mark[1]!);
  }
  return found.size ? [...found.values()] : [...marked].map((file) => ({ file, title: null }));
}

type Run = { id: number; html_url: string; head_sha: string; head_branch: string; status: string; conclusion: string | null };

/** Pages of 100 merge_group runs read, newest first, before giving up. */
const RUN_PAGES = 10;

async function json<T>(ports: ApprovalCiPorts, cwd: string, path: string): Promise<T> {
  const r = await ports.run(["gh", "api", path], cwd);
  if (r.code !== 0) throw new Error(`gh api ${path} exited ${r.code}: ${(r.err || r.out).trim().slice(0, 200)}`);
  return JSON.parse(r.out) as T;
}

/** The names of the failed tests, from the logs of every job the red is the code's in. */
async function redOf(ports: ApprovalCiPorts, cwd: string, repo: string, pr: number, run: Run, jobs: GithubJob[]): Promise<MergeGroupRed | null> {
  const verdict = classifyEjection(jobs);
  if (verdict.kind !== "own") return null;
  // The summary jobs name no test: their logs are not worth a download.
  const red = jobs.filter((j) => j.conclusion === "failure" && !["unit", "check", "verdict"].includes(j.name) && classifyEjection([j]).kind === "own");
  const logs = await Promise.all((red.length ? red : [verdict.job]).map(async (job) => {
    const r = await ports.run(["gh", "run", "view", "--job", String(job.id), "--log-failed", "-R", repo], cwd);
    return { job, tests: r.code === 0 ? failedTestsOf(r.out) : [] };
  }));
  const named = logs.find((l) => l.tests.length);
  const tests = new Map(logs.flatMap((l) => l.tests).map((t) => [`${t.file}\n${t.title ?? ""}`, t]));
  const job = named?.job ?? verdict.job;
  const step = job.steps?.find((s) => s.conclusion === "failure")?.name ?? verdict.step;
  return { pr, url: run.html_url, job: job.name, step, tests: [...tests.values()] };
}

/** What the newest merge group with a verdict tested, and why it fell. */
interface FallenGroup { red: MergeGroupRed; base: string; head: string }

/** The newest merge group of `pr` since `since` that says something about the code; `null` = nothing red. */
async function mergeGroupRed(ports: ApprovalCiPorts, cwd: string, repo: string, pr: number, since: string): Promise<FallenGroup | null> {
  // The queue names the ref after the commit the group was built on.
  const mine = new RegExp(`^gh-readonly-queue/.+/pr-${pr}-([0-9a-f]+)$`);
  let carried: Run[] = [];
  for (let page = 1; page <= RUN_PAGES; page++) {
    const { workflow_runs: all = [] } = await json<{ workflow_runs?: Run[] }>(ports, cwd,
      `repos/${repo}/actions/runs?event=merge_group&created=${encodeURIComponent(`>=${since}`)}&per_page=100&page=${page}`);
    const groups = new Map<string, Run[]>();
    for (const run of [...carried, ...all.filter((r) => mine.test(r.head_branch))]) {
      groups.set(run.head_branch, [...(groups.get(run.head_branch) ?? []), run]);
    }
    const last = all.length < 100;
    // A group's runs may straddle two pages: hold the oldest one until the next is read.
    const list = [...groups.values()];
    carried = last ? [] : list.pop() ?? [];
    for (const runs of list) {
      if (runs.every((r) => r.conclusion === "success")) return null;
      for (const run of runs.filter((r) => r.conclusion !== "success")) {
        const { jobs = [] } = await json<{ jobs?: GithubJob[] }>(ports, cwd, `repos/${repo}/actions/runs/${run.id}/jobs?per_page=100`);
        const red = await redOf(ports, cwd, repo, pr, run, jobs);
        if (red) return { red, base: mine.exec(run.head_branch)![1]!, head: run.head_sha };
      }
    }
    if (last) return null;
  }
  return null;
}

type ComparedFile = { filename: string; previous_filename?: string; status: string; sha: string; patch?: string };

/** The compare API lists at most this many files: at the cap the content cannot be compared. */
const COMPARE_FILE_CAP = 300;

/**
 * Can a change of `path` turn the red green? A red that names tests is not cured by documents, by other
 * tests or by the gate scripts; a red that names none (a gate) may be cured by any of them.
 */
function canCure(path: string, tests: readonly FailedTest[]): boolean {
  if (tests.some((t) => t.file === path)) return true;
  // Rewritten by every branch that touches the workflows, as main moves.
  // The single list before the folder: branches cut then still carry it.
  if (path === ".github/ci-queue-changes.txt" || path.startsWith(".github/ci-queue-changes/")) return false;
  if (!tests.length) return true;
  if (/\.md$|^(?:docs|openspec)\/|\.(?:test|spec)\.[cm]?[tj]sx?$/.test(path)) return false;
  return !path.startsWith("scripts/") || tests.some((t) => t.file.startsWith("scripts/"));
}

/**
 * What `base...head` changes, among the files that can cure the red. Only the added and removed lines
 * count: hunk headers and context move when main does. A file GitHub sends no patch for (binary, huge)
 * counts by its blob.
 */
async function contentOf(ports: ApprovalCiPorts, cwd: string, repo: string, base: string, head: string, tests: readonly FailedTest[]): Promise<string> {
  const { files = [] } = await json<{ files?: ComparedFile[] }>(ports, cwd, `repos/${repo}/compare/${base}...${head}`);
  if (files.length >= COMPARE_FILE_CAP) throw new Error(`${base}...${head} touches ${COMPARE_FILE_CAP} files or more`);
  return JSON.stringify(files
    .filter((f) => canCure(f.filename, tests) || (f.previous_filename && canCure(f.previous_filename, tests)))
    .map((f) => [f.filename, f.previous_filename ?? "", f.status,
      f.patch === undefined ? f.sha : f.patch.split("\n").filter((l) => l.startsWith("+") || l.startsWith("-"))])
    .sort((a, b) => String(a[0]).localeCompare(String(b[0]))));
}

/** The red of the newest group, when the pull request has not changed in anything that could cure it. */
async function standingRed(ports: ApprovalCiPorts, cwd: string, repo: string, pr: { number: number; created_at: string; base: { ref: string }; head: { sha: string } }): Promise<MergeGroupRed | null> {
  const fallen = await mergeGroupRed(ports, cwd, repo, pr.number, pr.created_at);
  if (!fallen) return null;
  const [tested, now] = await Promise.all([
    contentOf(ports, cwd, repo, fallen.base, fallen.head, fallen.red.tests),
    contentOf(ports, cwd, repo, pr.base.ref, pr.head.sha, fallen.red.tests),
  ]);
  return tested === now ? fallen.red : null;
}

async function skippedE2eOnClient(ports: ApprovalCiPorts, cwd: string, repo: string, pr: number, head: string): Promise<boolean> {
  const { check_runs: checks = [] } = await json<{ check_runs?: { name: string; conclusion: string | null }[] }>(ports, cwd,
    `repos/${repo}/commits/${head}/check-runs?per_page=100`);
  const e2e = checks.filter((c) => /^e2e( \(.*\))?$/.test(c.name));
  if (!e2e.length || !e2e.every((c) => c.conclusion === "skipped")) return false;
  const files = await ports.run(["gh", "api", `repos/${repo}/pulls/${pr}/files?per_page=100`, "--paginate", "--jq", ".[] | .filename, (.previous_filename // empty)"], cwd);
  if (files.code !== 0) throw new Error(`the files of PR #${pr} cannot be read: ${(files.err || files.out).trim().slice(0, 200)}`);
  return files.out.split("\n").some((f) => f.startsWith("client/src/"));
}

/**
 * The facts for an approval of `branch`, whose delivered commit is `commit`. A commit the pull request's
 * head does not contain is new work the queue has not seen.
 */
export async function readApprovalCi(ports: ApprovalCiPorts, input: { cwd: string; branch: string; commit: string | null }): Promise<ApprovalCi> {
  const facts: ApprovalCi = { red: null, e2eSkippedPr: null };
  const { cwd, branch, commit } = input;
  const attempt = async <T>(what: string, read: () => Promise<T>): Promise<T | null> => {
    try { return await read(); }
    catch (e) {
      console.warn(`[review] ${what} unreadable for ${branch}:`, e instanceof Error ? e.message : e);
      return null;
    }
  };
  const slug = await attempt("the repository", () => ports.repo(cwd));
  if (!slug?.ok) return facts;
  const repo = slug.value;
  const owner = repo.split("/")[0]!;
  const open = await attempt("the pull request", () => json<{ number: number; created_at: string; base: { ref: string }; head: { sha: string } }[]>(ports, cwd,
    `repos/${repo}/pulls?state=open&head=${encodeURIComponent(`${owner}:${branch}`)}&per_page=1`));
  const pr = open?.[0];
  if (!pr) return facts;
  const head = pr.head.sha;
  if (commit && !head.startsWith(commit)) {
    const compared = await attempt("the delivered commit", () => json<{ status: string }>(ports, cwd, `repos/${repo}/compare/${commit}...${head}`));
    if (compared?.status !== "ahead" && compared?.status !== "identical") return facts;
  }
  facts.red = await attempt("the merge groups", () => standingRed(ports, cwd, repo, pr));
  if (await attempt("the pull request checks", () => skippedE2eOnClient(ports, cwd, repo, pr.number, head))) facts.e2eSkippedPr = pr.number;
  return facts;
}
