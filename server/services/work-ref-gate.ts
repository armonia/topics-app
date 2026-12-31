/**
 * A DELIVERY NAMES THE REQUIREMENT IT CHANGES, OR IT IS NOT A DELIVERY (spec-flow D24).
 *
 * The CI `gates` job runs `spec-flow check-work-ref` on every pull request, and
 * the kickoff tells the agent to end every commit with `Req: <ID>` or
 * `Change: <name>`. Agents delivered without it anyway: on the night of
 * 17/12/2026 five cards (e36720a5, 7a60e80e, 9ef4b88e, 999bf9c6, 93647b59)
 * came back from CI for that one line, each costing a full round of agent, CI
 * and send-back (30-60 minutes).
 *
 * So the move to review runs THE SAME CHECK in the card's worktree, against
 * origin's main, before the card leaves the agent: a red is a refusal the agent
 * fixes in the same turn. Nothing is reimplemented here: the verdict and its
 * reasons are spec-flow's own, run through its CLI exactly as CI runs it.
 *
 * Only a project whose own CI asks for D24 is held to it: another project can
 * have `openspec/specs` and never write a trailer, and the server's spec-flow
 * must not refuse every delivery there.
 *
 * Fail open: no base to compare against, no spec-flow installed, a spawn that
 * fails or outlives its deadline, or spec-flow saying it is blind (exit 2) all
 * let the delivery through; CI still holds the line.
 */
import { dirname, join } from "node:path";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { runBounded, SPAWN_TIMEOUT } from "../../scripts/lib/git/bounded-spawn";
import { runGit } from "../../scripts/lib/git/run-git";

export interface WorkRefRun {
  code: number | null;
  output: string;
}

export interface WorkRefDeps {
  /** Does the project's CI run `check-work-ref`? false = the gate passes. */
  required?: (worktreePath: string) => boolean;
  /** The base the branch's commits are read against; null = none here, the gate passes. */
  base?: (worktreePath: string) => Promise<string | null>;
  /** Runs `spec-flow check-work-ref --base <base>` in the worktree. */
  check?: (worktreePath: string, base: string) => Promise<WorkRefRun | null>;
}

/** The project asks for D24 when one of its CI workflows runs `check-work-ref`. */
export function ciRequiresWorkRef(worktreePath: string): boolean {
  const dir = join(worktreePath, ".github", "workflows");
  try {
    return readdirSync(dir).some((f) => /\.ya?ml$/.test(f) && readFileSync(join(dir, f), "utf-8").includes("check-work-ref"));
  } catch {
    return false;
  }
}

/** origin's main, else the local main: the same base `strayBranches` reads. */
export async function defaultBase(worktreePath: string): Promise<string | null> {
  for (const ref of ["refs/remotes/origin/main", "refs/heads/main"]) {
    const r = await runGit(worktreePath, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], { timeoutMs: SPAWN_TIMEOUT.query });
    if (r.code === 0) return ref;
  }
  return null;
}

/** The spec-flow CLI the server was installed with; null when it is not there (production without devDependencies). */
export function specFlowCli(): string | null {
  try {
    const pkg = Bun.resolveSync("@armonia-io/spec-flow/package.json", import.meta.dir);
    // The entry file comes from the package's own bin map, not a literal name.
    const bin = (JSON.parse(readFileSync(pkg, "utf-8")) as { bin?: string | Record<string, string> }).bin;
    const rel = typeof bin === "string" ? bin : bin ? Object.values(bin)[0] : undefined;
    if (!rel) return null;
    const cli = join(dirname(pkg), rel);
    return existsSync(cli) ? cli : null;
  } catch {
    return null;
  }
}

export interface CheckSeams {
  cli?: () => string | null;
  run?: typeof runBounded;
}

/** Runs spec-flow's check; every way of not getting a verdict warns and returns null (the delivery goes on, CI holds). */
export async function defaultCheck(worktreePath: string, base: string, seams: CheckSeams = {}): Promise<WorkRefRun | null> {
  const cli = (seams.cli ?? specFlowCli)();
  if (!cli) {
    console.warn(`[work-ref-gate] spec-flow CLI not installed with the server: check skipped for ${worktreePath}`);
    return null;
  }
  const r = await (seams.run ?? runBounded)([process.execPath, cli, "check-work-ref", "--base", base], {
    cwd: worktreePath,
    stderr: "pipe",
    timeoutMs: SPAWN_TIMEOUT.query,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0", NO_COLOR: "1" },
  });
  if (r.spawnFailed) {
    console.warn(`[work-ref-gate] spec-flow could not be spawned in ${worktreePath}: check skipped`);
    return null;
  }
  if (r.timedOut) {
    console.warn(`[work-ref-gate] spec-flow check-work-ref timed out in ${worktreePath}: check skipped`);
    return null;
  }
  return { code: r.exitCode, output: `${r.stderr}\n${r.stdout}`.trim() };
}

/** The refusal text: spec-flow's own reasons, then the one gesture that fixes them. */
export function workRefReason(output: string): string {
  return (
    "no commit of your branch declares the requirement it changes (spec-flow D24, the same `check-work-ref` the CI `gates` job runs):\n" +
    `${output.trim()}\n` +
    "add a commit on your branch, even an empty one, whose message ends with the trailer `Req: <ID>` " +
    "(a `### Requirement:` of openspec/specs) or `Change: <name>` (a folder of openspec/changes), " +
    "e.g. `git commit --allow-empty -m \"Declare the requirement\" -m \"Req: <ID>\"`; " +
    "a reference that does not resolve is fixed the same way, naming one that exists. THEN set status='review'"
  );
}

/**
 * The refusal for the move to review when the branch in `worktreePath` names no
 * requirement, or names one that does not exist; null = the delivery may go on.
 */
export async function workRefRefusal(worktreePath: string, deps: WorkRefDeps = {}): Promise<string | null> {
  if (!(deps.required ?? ciRequiresWorkRef)(worktreePath)) return null;
  const base = await (deps.base ?? defaultBase)(worktreePath);
  if (!base) return null;
  const run = await (deps.check ?? defaultCheck)(worktreePath, base);
  if (!run || run.code !== 1) return null;
  return workRefReason(run.output);
}

/**
 * The same refusal for a branch planted in the repo by a node or cloud run: no
 * worktree exists for it, so a detached throwaway checkout of the branch is
 * read and removed. Fails open like the rest (a checkout that cannot be made = null).
 */
export async function workRefRefusalForBranch(repoPath: string, branch: string, deps: WorkRefDeps = {}): Promise<string | null> {
  const tmp = mkdtempSync(join(tmpdir(), "work-ref-branch-"));
  const dir = join(tmp, "wt");
  try {
    const add = await runGit(repoPath, ["worktree", "add", "--detach", "--quiet", dir, branch], { timeoutMs: SPAWN_TIMEOUT.query });
    if (add.code !== 0) return null;
    return await workRefRefusal(dir, deps);
  } finally {
    await runGit(repoPath, ["worktree", "remove", "--force", dir], { timeoutMs: SPAWN_TIMEOUT.query }).catch(() => undefined);
    rmSync(tmp, { recursive: true, force: true });
  }
}
