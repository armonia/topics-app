/**
 * THE RED OF THE MACHINE, on the commit a pull request shows (KANBAN-RECON-07):
 * a runner lost, a set-up step, a time limit. It is run again, never sent back to
 * the agent. The attempt number is GitHub's own, so the cap survives a restart.
 */
import { githubPort, runAttempt, type GithubPort, type GithubRun } from "./ci-evidence";
import { classifyEjection } from "../../scripts/lib/ci/merge-queue-ejection";

export type MachineRed =
  /** Nothing to rerun: green, no run, or a red the code wrote. */
  | { kind: "none" }
  | { kind: "running"; reruns: number }
  | { kind: "machine"; reruns: number; failedAt: number | null; why: string; runIds: number[] };

export type CiPort = Pick<GithubPort, "repo" | "runs" | "jobs">;

const RED = new Set(["failure", "timed_out", "cancelled", "startup_failure"]);

function must<T>(got: { ok: true; value: T } | { ok: false; error: string }): T {
  if (!got.ok) throw new Error(got.error);
  return got.value;
}

/** Throws when GitHub cannot be read. */
export async function readMachineRed(repoPath: string, head: string, port: CiPort = githubPort()): Promise<MachineRed> {
  const repo = must(await port.repo(repoPath));
  // The newest run of each workflow: an older one was superseded.
  const latest = new Map<string, GithubRun & { updated_at?: string }>();
  for (const run of must(await port.runs(repo, head))) {
    if ((latest.get(run.path)?.id ?? 0) < run.id) latest.set(run.path, run);
  }
  const runs = [...latest.values()];
  const reruns = Math.max(0, ...runs.map((r) => runAttempt(r) - 1));
  if (runs.some((r) => r.status !== "completed")) return { kind: "running", reruns };
  const why: string[] = [];
  const runIds: number[] = [];
  let failedAt: number | null = null;
  for (const run of runs.filter((r) => RED.has(r.conclusion ?? ""))) {
    const verdict = classifyEjection(must(await port.jobs(repo, run.id)));
    // One red of the code and a rerun would only hide it; a run with no jobs has its own door.
    if (verdict.kind !== "environmental" || !verdict.proven) return { kind: "none" };
    why.push(verdict.why);
    runIds.push(run.id);
    const ended = Date.parse(run.updated_at ?? "");
    if (Number.isFinite(ended)) failedAt = Math.max(failedAt ?? 0, ended);
  }
  return runIds.length ? { kind: "machine", reruns, failedAt, why: why.join(", "), runIds } : { kind: "none" };
}

export type RunGh = (argv: string[], cwd: string) => Promise<{ code: number; out: string; err: string }>;

/** Reruns the failed jobs, read again first: asking twice changes nothing once they run. `false` = nothing left to rerun. */
export async function rerunMachineRed(repoPath: string, head: string, run: RunGh, port: CiPort = githubPort()): Promise<boolean> {
  const now = await readMachineRed(repoPath, head, port);
  if (now.kind !== "machine") return false;
  const repo = must(await port.repo(repoPath));
  for (const id of now.runIds) {
    const r = await run(["gh", "run", "rerun", String(id), "--failed", "--repo", repo], repoPath);
    if (r.code !== 0) throw new Error(`GitHub refused to rerun run ${id}: ${(r.err || r.out).trim().slice(0, 200)}`);
  }
  return true;
}
