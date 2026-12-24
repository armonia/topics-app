import { spawnCapped } from "./ci-evidence";

/** What GitHub says about the CI workflow of one exact commit. */
export type CommitCi =
  | { state: "green" }
  | { state: "red"; failed: string[]; url: string | null }
  | { state: "running" }
  /** GitHub answered and lists no run of this commit (yet: one is created a few seconds after a push). */
  | { state: "unlisted" }
  /** A run that ended without a verdict, or GitHub did not answer. */
  | { state: "absent" };

/** The aggregating jobs of ci.yml: red only because another job is (or was cut), so they name nothing. */
const AGGREGATORS = new Set(["verdict", "check"]);
const RED = new Set(["failure", "timed_out"]);
const FULL_SHA = /^[0-9a-f]{40}$/i;

function parsed<T>(out: string): T | null {
  try { return JSON.parse(out) as T; } catch { return null; }
}

/** The latest CI workflow run of `commit`, read once. Never throws. */
export async function commitCi(repo: string, commit: string): Promise<CommitCi> {
  const absent: CommitCi = { state: "absent" };
  if (!repo || !commit) return absent;
  const list = await spawnCapped(["gh", "run", "list", "--commit", commit, "--workflow", "ci.yml", "--limit", "1", "--json", "databaseId,headSha,status,conclusion,url"], repo);
  if (list.code !== 0) return absent;
  const run = parsed<Array<{ databaseId?: number; headSha?: string; status?: string; conclusion?: string; url?: string }>>(list.out)?.[0];
  if (!run) return parsed<unknown[]>(list.out)?.length === 0 ? { state: "unlisted" } : absent;
  // The answer must be about this very commit: a green of another one says nothing.
  const head = (run.headSha ?? "").toLowerCase();
  const want = commit.toLowerCase();
  if (FULL_SHA.test(want) ? head !== want : !head.startsWith(want)) return absent;
  if (run.status !== "completed") return { state: "running" };
  if (run.conclusion === "success") return { state: "green" };
  if (!RED.has(run.conclusion ?? "")) return absent;
  const view = await spawnCapped(["gh", "run", "view", String(run.databaseId), "--json", "jobs"], repo);
  if (view.code !== 0) return absent;
  const jobs = parsed<{ jobs?: Array<{ name: string; conclusion?: string }> }>(view.out)?.jobs ?? [];
  const failed = jobs.filter((j) => RED.has(j.conclusion ?? "") && !AGGREGATORS.has(j.name)).map((j) => j.name);
  return failed.length ? { state: "red", failed, url: run.url ?? null } : absent;
}

/** True when the latest CI workflow run of a commit has completed with success. */
export async function commitCiGreen(repo: string, commit: string): Promise<boolean> {
  return (await commitCi(repo, commit)).state === "green";
}
