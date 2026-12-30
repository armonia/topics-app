/** @covers LAND-05 */
/** The rest of a branch is asked of a main just read from origin. */
import { test, expect } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { outsidePublishedMain } from "./branch-outside-main";
import { spawnCapped } from "./ci-evidence";
import { gitEnv } from "../../tests/setup/bun-test-preload";

const git = (cwd: string, ...a: string[]) => {
  const r = spawnSync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...a], { encoding: "utf8", env: gitEnv() });
  if (r.status !== 0) throw new Error(`git ${a.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
};
const commit = (cwd: string, file: string) => { writeFileSync(join(cwd, file), file); git(cwd, "add", file); git(cwd, "commit", "-qm", file); return git(cwd, "rev-parse", "HEAD"); };

test("the rest that a train brought is found after fetching main", async () => {
  const root = mkdtempSync(join(tmpdir(), "outside-published-"));
  try {
    const origin = join(root, "origin.git"); const board = join(root, "board"); const train = join(root, "train");
    git(root, "init", "-q", "--bare", "-b", "main", origin);
    git(root, "clone", "-q", origin, board);
    git(board, "switch", "-qc", "main");
    commit(board, "base");
    git(board, "push", "-q", "origin", "main");
    git(board, "switch", "-qc", "topics/card");
    const delivered = commit(board, "one");
    const rest = commit(board, "two");
    git(board, "push", "-q", "origin", "topics/card");
    const asked = () => outsidePublishedMain(spawnCapped, board, "topics/card", delivered);
    expect(await asked()).toBe(delivered);

    // The train merges the whole branch from another checkout: this one has not fetched.
    git(root, "clone", "-q", origin, train);
    git(train, "merge", "--no-ff", "-qm", "train", rest);
    git(train, "push", "-q", "origin", "main");
    expect(await asked()).toBeNull();
  } finally { rmSync(root, { recursive: true, force: true }); }
});
