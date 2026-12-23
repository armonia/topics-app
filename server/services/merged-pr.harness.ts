/** A temporary git repo whose branch reached main as a squash, for the merged pull request rule. */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gitEnv } from "../../tests/setup/bun-test-preload";
import type { MergedPrLookup } from "./merged-pr-files";

export interface SquashedPr { branch: string; tip: string; mergeCommit: string }

export function squashRepo() {
  const dir = mkdtempSync(join(tmpdir(), "merged-pr-"));
  const repo = join(dir, "repo");
  mkdirSync(repo);
  const git = (...args: string[]) => {
    const r = spawnSync("git", args, { cwd: repo, env: gitEnv(), encoding: "utf8", timeout: 30_000 });
    if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
    return r.stdout.trim();
  };
  const commit = (file: string, body: string, message: string) => {
    writeFileSync(join(repo, file), body);
    git("add", "-A");
    git("-c", "commit.gpgsign=false", "commit", "-q", "--no-verify", "-m", message);
    return git("rev-parse", "HEAD");
  };
  git("init", "-q", "-b", "main");
  git("config", "user.name", "Gc Test");
  git("config", "user.email", "gc-test@example.invalid");
  commit("a.txt", "one\n", "base");
  return {
    dir,
    repo,
    git,
    branchExists: (b: string) => git("branch", "--list", b) !== "",
    /** A commit on `branch`, then back to main. */
    commitOn(branch: string, file: string, body: string) {
      git("checkout", "-q", branch);
      commit(file, body, "card: late");
      git("checkout", "-q", "main");
    },
    /** Two commits on the branch, squashed into main, then main edits one of the same files again. */
    squashedBranch(branch = "topics/glassy-dawn"): SquashedPr {
      git("checkout", "-qb", branch);
      commit("a.txt", "one\nfrom the card\n", "card: first");
      const tip = commit("b.txt", "new file\n", "card: second");
      git("checkout", "-q", "main");
      git("merge", "-q", "--squash", branch);
      git("-c", "commit.gpgsign=false", "commit", "-q", "--no-verify", "-m", "card (#5063)");
      const mergeCommit = git("rev-parse", "HEAD");
      commit("a.txt", "one\nmain moved on\n", "main moved on");
      return { branch, tip, mergeCommit };
    },
    lookupOf(pr: SquashedPr, over: { intoDefault?: boolean } = {}): MergedPrLookup {
      return async () => ({ ok: true, value: [{ number: 5063, state: "MERGED", mergeCommit: pr.mergeCommit, headRefOid: pr.tip, armed: false, dequeued: false, intoDefault: true, ...over }] });
    },
    dispose: () => { rmSync(dir, { recursive: true, force: true }); },
  };
}

export type SquashRepo = ReturnType<typeof squashRepo>;
