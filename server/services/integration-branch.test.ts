/**
 * The integration branch of a repo whose trunk is not called `main`.
 *
 * @covers LAND-26
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { spawnSync } from "child_process";
import { tmpdir } from "os";
import { join } from "path";
import { integrationBranch, integrationBranchSync } from "../../scripts/lib/git/integration-branch";
import { publishedMainRef } from "../../scripts/lib/git/branch-status";
import { resolveWorktreeBaseRef } from "./worktree-base-ref";
import { gitEnv } from "../../tests/setup/bun-test-preload";

let root: string;
let clone: string;

function git(cwd: string, ...args: string[]): string {
  const r = spawnSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false",
    "-c", "protocol.file.allow=always", ...args], { cwd, encoding: "utf8", env: gitEnv() });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} → ${r.status}: ${r.stderr}`);
  return r.stdout.trim();
}

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "int-branch-"));
  const seed = join(root, "seed");
  const origin = join(root, "origin.git");
  clone = join(root, "clone");
  spawnSync("git", ["init", "-q", "-b", "trunk", seed], { env: gitEnv() });
  writeFileSync(join(seed, "a.txt"), "a\n");
  git(seed, "add", ".");
  git(seed, "commit", "-qm", "first");
  git(root, "clone", "-q", "--bare", seed, origin);
  git(root, "clone", "-q", origin, clone);
  // Stale local `main`, as in a repo that once had one.
  git(clone, "branch", "main", "HEAD");
});

afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("integration branch", () => {
  test("origin/HEAD = trunk: land target, published ref and worktree base all say trunk", async () => {
    expect(await integrationBranch(clone)).toBe("trunk");
    expect(integrationBranchSync(clone)).toBe("trunk");
    expect(await publishedMainRef(clone)).toBe("refs/remotes/origin/trunk");
    const base = await resolveWorktreeBaseRef(clone);
    expect(base.baseRef).toBe("origin/trunk");
    expect(base.fallback).toBe(false);
  });

  test("topics.mainBranch wins over origin/HEAD", async () => {
    git(clone, "config", "topics.mainBranch", "release");
    expect(await integrationBranch(clone)).toBe("release");
    expect(integrationBranchSync(clone)).toBe("release");
    git(clone, "config", "--unset", "topics.mainBranch");
  });
});
