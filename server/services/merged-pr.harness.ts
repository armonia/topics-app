/** A temporary git repo whose branch reached main as a squash, for the merged pull request rule. */
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { gitEnv } from "../../tests/setup/bun-test-preload";
import type { MergedPrLookup } from "./merged-pr-files";
import type { MergedPrIndex } from "./merged-pr-index";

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
    mkdirSync(dirname(join(repo, file)), { recursive: true });
    writeFileSync(join(repo, file), body);
    return commitAll(message);
  };
  const commitAll = (message: string) => {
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
    /** Main edits another line of the branch's file before the squash lands. */
    squashedOverMovedMain(branch = "topics/cheery-bobcat"): SquashedPr {
      const lines = (first: string, last: string) => `${first}\n2\n3\n4\n5\n6\n7\n${last}\n`;
      commit("c.txt", lines("1", "8"), "shared file");
      git("checkout", "-qb", branch);
      const tip = commit("c.txt", lines("1", "from the card"), "card");
      git("checkout", "-q", "main");
      commit("c.txt", lines("main first", "8"), "main moved on");
      git("merge", "-q", "--squash", branch);
      git("-c", "commit.gpgsign=false", "commit", "-q", "--no-verify", "-m", "card (#5063)");
      return { branch, tip, mergeCommit: git("rev-parse", "HEAD") };
    },
    /** Main renames `from` (a file or a folder) to `to` after the branch forked, then the squash lands. */
    squashedOverRename(from: string, to: string, file: string, branch = "topics/moved"): SquashedPr {
      const lines = (last: string) => `1\n2\n3\n4\n5\n6\n7\n${last}\n`;
      commit(file, lines("8"), "shared file");
      git("checkout", "-qb", branch);
      const tip = commit(file, lines("from the card"), "card");
      git("checkout", "-q", "main");
      renameSync(join(repo, from), join(repo, to));
      commitAll("main renamed it");
      git("merge", "-q", "--squash", branch);
      git("-c", "commit.gpgsign=false", "commit", "-q", "--no-verify", "-m", "card (#5063)");
      return { branch, tip, mergeCommit: git("rev-parse", "HEAD") };
    },
    lookupOf(pr: SquashedPr, over: { intoDefault?: boolean } = {}): MergedPrLookup {
      return async () => ({ ok: true, value: [{ number: 5063, state: "MERGED", mergeCommit: pr.mergeCommit, headRefOid: pr.tip, armed: false, dequeued: false, intoDefault: true, ...over }] });
    },
    /** The bulk listing: the pull request of `pr`, under each of `branches`. */
    indexOf(pr: SquashedPr, branches: string[] = [pr.branch]): MergedPrIndex {
      return async () => ({ ok: true, value: new Map(branches.map((b) => [b, [{ number: 5063, state: "MERGED" as const, mergeCommit: pr.mergeCommit, headRefOid: pr.tip, armed: false, dequeued: false, intoDefault: true }]])) });
    },
    dispose: () => { rmSync(dir, { recursive: true, force: true }); },
  };
}

export type SquashRepo = ReturnType<typeof squashRepo>;
