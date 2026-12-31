/**
 * The inspector behind the scheduled review (`scheduled-review.ts`): one
 * throwaway checkout of the delivered commit, main merged in memory with
 * `git merge-tree`, and the test files the delivery touched, each run alone.
 * A file the pull request CI already ran green on this commit is not run again.
 * The checkout lives in the scratch folder of the node checks and is removed
 * before the answer, whatever it is.
 */
import { existsSync, mkdirSync, rmSync, symlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { runBounded, SPAWN_TIMEOUT } from "../../scripts/lib/git/bounded-spawn";
import { runGit } from "../../scripts/lib/git/run-git";
import { turnHostBinary } from "../providers/native/turn-host-binary";
import type { InspectionReport, TestFailure } from "./scheduled-review";
import { ensureScratchDir } from "./worktree-scratch";
import { addDetachedWorktree } from "./worktree-add";

const TEST_FILE = /\.(test|spec)\.[jt]sx?$/;
/** E2E specs need a browser, which a scheduled pass never launches. */
const E2E_FOLDER = /(^|\/)e2e\//;
const TEST_RUN_TIMEOUT_MS = 5 * 60_000;
const MAX_TEST_FILES = 12;
/** Folders of the repository with installed packages of their own: the root and the web client. */
const PACKAGE_DIRS = ["", "client"];
/** The roots of the unit suite the CI runs: `SUITE_ROOTS` of `scripts/test-unit-shards.ts`, held equal by a test. */
export const CI_UNIT_ROOTS = ["client/src", "server", "runtime", "shared", "relay", "tests/unit", "tests/integration", "scripts", "cli"];
const TURN_HOST_CRATE = "native/turn-host";
const TURN_HOST_PATH = `${TURN_HOST_CRATE}/target/release/turn-host${process.platform === "win32" ? ".exe" : ""}`;

export interface InspectOptions {
  /** The pull request CI ran the unit suite green on this very commit. */
  unitRanInCi?: boolean;
  /** Where to look for a built turn host, first match wins. */
  turnHosts?: readonly string[];
}

/** The environment of a delivery's test: none of the server's own settings, and no data folder that would override the test's. */
function reviewTestEnv(server: Record<string, string | undefined>, home: string, turnHost: string | undefined): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(server)) {
    if (!key.startsWith("TOPICS_") && key !== "DATA_DIR" && key !== "APP_DATA_DIR") env[key] = value;
  }
  // A home of its own keeps the live folders out of reach; unreviewed code never gets them.
  Object.assign(env, { HOME: home, USERPROFILE: home, NODE_ENV: "test" });
  if (turnHost) env.TOPICS_TURN_HOST_BIN = turnHost;
  return env;
}

/** Names of the failed tests in a `bun test` log: its `(fail) name` lines. */
export function failedTestNames(output: string): string[] {
  const names: string[] = [];
  for (const line of output.split(/\r?\n/)) {
    const m = /^\(fail\)\s+(.+?)(?:\s+\[[\d.]+m?s\])?\s*$/.exec(line);
    if (m) names.push(m[1]!);
  }
  return names;
}

/** The conflicting files `git merge-tree --write-tree --name-only` lists after the tree line. */
export function conflictedFiles(stdout: string): string[] {
  const lines = stdout.split(/\r?\n/);
  const blank = lines.indexOf("");
  return (blank < 0 ? [] : lines.slice(1, blank)).filter(Boolean);
}

export async function inspectDelivery(repoPath: string, taskId: string, commit: string, files: readonly string[], options: InspectOptions = {}): Promise<InspectionReport> {
  const git = (cwd: string, args: string[], timeoutMs: number = SPAWN_TIMEOUT.query) => runGit(cwd, args, { timeoutMs });
  // A fetch that fails inspects against the main this machine has: stale, never wrong.
  await git(repoPath, ["fetch", "--quiet", "origin", "main"], SPAWN_TIMEOUT.write);
  const merge = await git(repoPath, ["merge-tree", "--write-tree", "--name-only", "origin/main", commit]);
  // A spawn that failed answers 1 too (see `runGit`): only a tree line on stdout is a real conflict.
  if (merge.code === 1 && /^[0-9a-f]{40,64}/.test(merge.stdout)) return { kind: "conflict", files: conflictedFiles(merge.stdout) };
  if (merge.code !== 0) return { kind: "unmeasured", why: `merge-tree: ${merge.stderr.trim().slice(0, 200)}` };

  const touched = files.filter((f) => TEST_FILE.test(f) && !E2E_FOLDER.test(f));
  const ranInCi = (f: string) => !!options.unitRanInCi && /\.test\.tsx?$/.test(f) && CI_UNIT_ROOTS.some((root) => f.startsWith(`${root}/`));
  const tests = touched.filter((f) => !ranInCi(f)).slice(0, MAX_TEST_FILES);
  const fromCi = touched.filter(ranInCi);
  if (tests.length === 0) return { kind: "green", tested: fromCi };

  const dir = join(ensureScratchDir("node-checks"), `review-${taskId.slice(0, 8)}`);
  try {
    const add = await addDetachedWorktree((cwd, args) => git(cwd, args, SPAWN_TIMEOUT.long), repoPath, dir, commit);
    if (add.code !== 0) return { kind: "unmeasured", why: `worktree add: ${add.stderr.trim().slice(0, 200)}` };
    // The checkout has no installed packages of its own: the repository's are reused.
    for (const pkg of PACKAGE_DIRS) {
      const modules = join(repoPath, pkg, "node_modules");
      const link = join(dir, pkg, "node_modules");
      if (existsSync(modules) && existsSync(join(dir, pkg)) && !existsSync(link)) symlinkSync(modules, link, "junction");
    }
    const home = join(dir, ".review-home");
    mkdirSync(home, { recursive: true });
    // A checkout has no built turn host: the machine's one is lent, by variable and at the path the harness reads.
    const needsHost = existsSync(join(dir, TURN_HOST_CRATE, "Cargo.toml"));
    const turnHost = (options.turnHosts ?? [process.env.TOPICS_TURN_HOST_BIN, join(repoPath, TURN_HOST_PATH), turnHostBinary({})])
      .find((bin): bin is string => !!bin && existsSync(bin));
    if (needsHost && turnHost) {
      mkdirSync(dirname(join(dir, TURN_HOST_PATH)), { recursive: true });
      symlinkSync(turnHost, join(dir, TURN_HOST_PATH), "file");
    }
    const env = reviewTestEnv(process.env, home, turnHost);
    const failures: TestFailure[] = [];
    for (const file of tests) {
      if (!existsSync(join(dir, file))) continue; // deleted by the delivery
      const run = await runBounded(["bun", "test", file], { cwd: dir, env, stderr: "pipe", timeoutMs: TEST_RUN_TIMEOUT_MS });
      if (run.spawnFailed) return { kind: "unmeasured", why: `bun test: ${run.spawnError ?? "did not start"}` };
      if (run.timedOut) return { kind: "unmeasured", why: `bun test ${file}: timeout` };
      if (run.exitCode !== 0) {
        // Without the host a red says nothing about the delivery.
        if (needsHost && !turnHost) return { kind: "unmeasured", why: `bun test ${file}: red with no turn-host binary on this machine` };
        const names = failedTestNames(`${run.stdout}\n${run.stderr}`);
        if (names.length === 0) failures.push({ file });
        else for (const test of names.slice(0, 3)) failures.push({ file, test });
      }
    }
    return failures.length > 0 ? { kind: "red", failures } : { kind: "green", tested: [...fromCi, ...tests] };
  } finally {
    await git(repoPath, ["worktree", "remove", "--force", dir], SPAWN_TIMEOUT.long);
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* the scratch sweep takes it */ }
  }
}
