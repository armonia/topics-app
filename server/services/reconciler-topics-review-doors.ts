/**
 * The reviewer's doors on this machine: two throwaway checkouts (the delivery
 * and its merge base), `bun test` in an environment of its own, and a model
 * session with no tools.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";
import { runBounded, SPAWN_TIMEOUT } from "../../scripts/lib/git/bounded-spawn";
import { resolveClaudeBin } from "../lib/claude-bin";
import { setProviderHold } from "../lib/provider-hold";
import { parseClaudeUsageLimit } from "../providers/claude/usage-limit";
import { runGit } from "../../scripts/lib/git/run-git";
import { ensureScratchDir } from "./worktree-scratch";
import type { Checkout } from "./reconciler-topics-reviewer";
import { addDetachedWorktree } from "./worktree-add";

const TEST_TIMEOUT_MS = 5 * 60_000;
const MODEL_TIMEOUT_MS = 10 * 60_000;
/** The code under test is unreviewed and the probes are a model's: no credential goes into their environment. */
const SECRET = /TOKEN|SECRET|PASSWORD|CREDENTIAL|API_?KEY|_KEY$/i;

export async function mergeBaseOf(repoPath: string, commit: string): Promise<string | null> {
  await runGit(repoPath, ["fetch", "--quiet", "origin", "main"], { timeoutMs: SPAWN_TIMEOUT.write });
  for (const main of ["origin/main", "main"]) {
    const r = await runGit(repoPath, ["merge-base", main, commit], { timeoutMs: SPAWN_TIMEOUT.query });
    if (r.code === 0) return r.stdout.trim();
  }
  return null;
}

export async function openCheckout(repoPath: string, taskId: string, commit: string): Promise<Checkout | { why: string }> {
  const base = await mergeBaseOf(repoPath, commit);
  if (!base) return { why: "no merge base with main" };
  const root = join(ensureScratchDir("node-checks"), `reviewer-${taskId.slice(0, 8)}-${commit.slice(0, 8)}`);
  const dirs = { delivery: join(root, "delivery"), base: join(root, "base") };
  const git = (args: string[]) => runGit(repoPath, args, { timeoutMs: SPAWN_TIMEOUT.long });
  const dispose = async () => {
    for (const dir of Object.values(dirs)) await git(["worktree", "remove", "--force", dir]);
    try { rmSync(root, { recursive: true, force: true }); } catch { /* the scratch sweep takes it */ }
    await git(["worktree", "prune"]);
  };
  await dispose(); // what a run cut by a restart left behind
  for (const [dir, ref] of [[dirs.delivery, commit], [dirs.base, base]] as const) {
    const add = await addDetachedWorktree((cwd, args) => runGit(cwd, args, { timeoutMs: SPAWN_TIMEOUT.long }), repoPath, dir, ref);
    if (add.code !== 0) { await dispose(); return { why: `worktree add: ${add.stderr.trim().slice(0, 200)}` }; }
    // The client has packages of its own (React, Zustand): without them a sound client test is red.
    for (const rel of ["node_modules", join("client", "node_modules")]) {
      const source = join(repoPath, rel);
      const target = join(dir, rel);
      if (existsSync(source) && !existsSync(target) && existsSync(dirname(target))) symlinkSync(source, target, "junction");
    }
  }
  const home = join(root, "home");
  mkdirSync(home, { recursive: true });
  const env: Record<string, string | undefined> = {
    ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !SECRET.test(k))),
    HOME: home, USERPROFILE: home, APP_DATA_DIR: join(home, "data"), TOPICS_DATA_DIR: join(home, "data"), NODE_ENV: "test",
  };
  /** A path of one checkout, `null` when a link in the tree would lead outside it. */
  const inside = (dir: string, file: string): string | null => {
    let at = join(dir, file);
    while (!existsSync(at) && at !== dir) at = dirname(at);
    return `${realpathSync(at)}${sep}`.startsWith(`${realpathSync(dir)}${sep}`) ? join(dir, file) : null;
  };
  return {
    async test(file, at) {
      const run = await runBounded(["bun", "test", `./${file}`], { cwd: dirs[at], env, stderr: "pipe", timeoutMs: TEST_TIMEOUT_MS });
      if (run.spawnFailed) return null;
      return { exit: run.exitCode ?? 1, output: `${run.stdout}\n${run.stderr}`, timedOut: run.timedOut };
    },
    read(file) {
      const path = inside(dirs.delivery, file);
      try { return path ? readFileSync(path, "utf8") : null; } catch { return null; }
    },
    write(file, content) {
      for (const dir of Object.values(dirs)) {
        const path = inside(dir, file);
        if (!path) continue;
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, content);
      }
    },
    dispose,
  };
}

/**
 * What a `claude -p` run answered, or `null`. A run that failed on the plan's usage limit records the hold,
 * so no reviewer starts until the plan opens again.
 */
export function readModelRun(run: { stdout: string; stderr?: string; exitCode: number | null; timedOut?: boolean; spawnFailed?: boolean }): string | null {
  let errored = false;
  try { errored = (JSON.parse(run.stdout) as { is_error?: unknown }).is_error === true; } catch { /* not an envelope */ }
  if (!run.spawnFailed && !run.timedOut && run.exitCode === 0 && !errored) return run.stdout;
  const limit = parseClaudeUsageLimit(`${run.stdout}\n${run.stderr ?? ""}`);
  if (limit) setProviderHold({ untilMs: limit.untilMs, window: "usage_limit", reason: limit.reason });
  return null;
}

/** One model session in an empty folder: no tools, no MCP, no skills, the prompt on stdin. */
export async function askReviewerModel(prompt: string, model: string): Promise<string | null> {
  const cwd = mkdtempSync(join(tmpdir(), "reviewer-"));
  try {
    const run = await runBounded(
      [resolveClaudeBin() ?? "claude", "-p", "--model", model, "--output-format", "json", "--tools", "", "--strict-mcp-config", "--disable-slash-commands", "--setting-sources", "project", "--no-session-persistence"],
      { cwd, timeoutMs: MODEL_TIMEOUT_MS, stderr: "pipe", stdinData: prompt, env: { ...process.env, CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1" } },
    );
    return readModelRun(run);
  } finally { rmSync(cwd, { recursive: true, force: true }); }
}
