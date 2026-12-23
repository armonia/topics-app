/**
 * The checks of a pull request's head commit, read and judged for the wait's wake.
 * GitHub's rollup alone is not enough: it turns FAILURE while other checks are
 * still running, and counts a cancelled optional check like a failed required one.
 *
 * Read over REST: the same answers can be captured anywhere a token works, so
 * the tests run on a real sample (fixtures/pr-5118.rest.json).
 */
import { conditionalApi, listField, type spawnCapped } from "../services/ci-evidence";

export interface ChecksVerdict {
  /** PENDING while anything is still to come, then SUCCESS, FAILURE or CANCELLED; the rollup when no check is visible. */
  checks: string | null;
  /** The checks that are not green, by name, grouped by outcome and required or not; empty when all are. */
  notes: string;
}

interface CheckRun { id: number; name: string; status: string; conclusion: string | null; app?: { slug?: string } | null; check_suite?: { id?: number } | null }
interface CommitStatus { context: string; state: string }
interface WorkflowRun { check_suite_id?: number; workflow_id?: number; event?: string }

export interface HeadChecks {
  checkRuns: CheckRun[];
  statuses: CommitStatus[];
  workflowRuns: WorkflowRun[];
  /** Names the base branch requires. */
  required: Set<string>;
}

type Outcome = "green" | "running" | "failed" | "cancelled";

const GREEN = new Set(["success", "neutral", "skipped"]);
const NAMES_PER_GROUP = 10;
/** Pages of 100 read before giving up on a list. */
const MAX_PAGES = 10;

/** One REST GET; throws on a failed call, so a half-read head commit is never judged. */
async function get(path: string, run: typeof spawnCapped): Promise<string> {
  const r = await conditionalApi(path, process.cwd(), run);
  if (r.code !== 0) throw new Error(`gh api ${path} exited ${r.code}: ${(r.err || r.out).trim().slice(0, 200)}`);
  return r.out;
}

async function listAll<T>(path: string, field: string, run: typeof spawnCapped): Promise<T[]> {
  const all: T[] = [];
  for (let page = 1; page <= MAX_PAGES; page++) {
    const items = listField<T>(await get(`${path}${path.includes("?") ? "&" : "?"}per_page=100&page=${page}`, run), field);
    all.push(...items);
    if (items.length < 100) return all;
  }
  throw new Error(`gh api ${path}: more than ${MAX_PAGES * 100} items`);
}

/** Required names from the branch rulesets and from classic branch protection. */
async function requiredNames(repo: string, base: string, run: typeof spawnCapped): Promise<Set<string>> {
  const branch = encodeURIComponent(base);
  const rules = JSON.parse(await get(`repos/${repo}/rules/branches/${branch}`, run)) as { type?: string; parameters?: { required_status_checks?: { context: string }[] } }[];
  const names = new Set(rules.filter((r) => r.type === "required_status_checks").flatMap((r) => r.parameters?.required_status_checks ?? []).map((c) => c.context));
  try {
    const classic = JSON.parse(await get(`repos/${repo}/branches/${branch}`, run)) as { protection?: { required_status_checks?: { contexts?: string[] } } };
    for (const c of classic.protection?.required_status_checks?.contexts ?? []) names.add(c);
  } catch (e) {
    // A base branch deleted after the merge has no protection left to read.
    if (!String(e).includes("HTTP 404")) throw e;
  }
  return names;
}

export async function readHeadChecks(repo: string, number: number, run: typeof spawnCapped): Promise<HeadChecks> {
  const pull = JSON.parse(await get(`repos/${repo}/pulls/${number}`, run)) as { head: { sha: string }; base: { ref: string } };
  const commit = `repos/${repo}/commits/${pull.head.sha}`;
  return {
    checkRuns: await listAll<CheckRun>(`${commit}/check-runs`, "check_runs", run),
    statuses: await listAll<CommitStatus>(`${commit}/status`, "statuses", run),
    workflowRuns: await listAll<WorkflowRun>(`repos/${repo}/actions/runs?head_sha=${pull.head.sha}`, "workflow_runs", run),
    required: await requiredNames(repo, pull.base.ref, run),
  };
}

function outcomeOfRun(c: CheckRun): Outcome {
  if (c.status !== "completed") return "running";
  return GREEN.has(c.conclusion ?? "") ? "green" : c.conclusion === "cancelled" ? "cancelled" : "failed";
}

/** A head commit keeps the older runs of a check (cancelled by a newer one, say): only the latest speaks. */
function latestRuns({ checkRuns, workflowRuns }: HeadChecks): CheckRun[] {
  const workflows = new Map(workflowRuns.map((w) => [w.check_suite_id, `${w.workflow_id}:${w.event}`]));
  const latest = new Map<string, CheckRun>();
  for (const c of checkRuns) {
    const key = JSON.stringify([c.app?.slug, workflows.get(c.check_suite?.id), c.name]);
    const seen = latest.get(key);
    if (!seen || c.id >= seen.id) latest.set(key, c);
  }
  return [...latest.values()];
}

/**
 * The verdict is the required checks' one; with no required check, every check counts.
 * `clean` strips what a check's name must not carry into a chat message.
 */
export function judgeChecks(rollup: string, head: HeadChecks, clean: (name: string) => string): ChecksVerdict {
  const found = [
    ...latestRuns(head).map((c) => ({ name: c.name, outcome: outcomeOfRun(c) })),
    ...head.statuses.map((s): { name: string; outcome: Outcome } => ({ name: s.context, outcome: s.state === "success" ? "green" : s.state === "pending" ? "running" : "failed" })),
  ];
  // A required check that never reported is still awaited.
  const missing = [...head.required].filter((name) => !found.some((c) => c.name === name)).map((name) => ({ name, outcome: "running" as Outcome }));
  const seen = [...found, ...missing].map((c) => ({ name: clean(c.name), required: head.required.has(c.name), outcome: c.outcome }));
  const notes: string[] = [];
  for (const outcome of ["failed", "cancelled", "running"] as const) {
    for (const required of [true, false]) {
      const names = seen.filter((c) => c.outcome === outcome && c.required === required).map((c) => c.name);
      if (!names.length) continue;
      const more = names.length > NAMES_PER_GROUP ? ` and ${names.length - NAMES_PER_GROUP} more` : "";
      notes.push(`${outcome === "running" ? "still running" : outcome}, ${required ? "required" : "not required"}: ${names.slice(0, NAMES_PER_GROUP).join(", ")}${more}`);
    }
  }
  const verdict = (checks: string): ChecksVerdict => ({ checks, notes: notes.join("; ") });
  if (!seen.length) return verdict(rollup);
  if (seen.some((c) => c.outcome === "running")) return verdict("PENDING");
  const required = seen.filter((c) => c.required);
  const pool = required.length ? required : seen;
  return verdict(pool.some((c) => c.outcome === "failed") ? "FAILURE" : pool.some((c) => c.outcome === "cancelled") ? "CANCELLED" : "SUCCESS");
}
