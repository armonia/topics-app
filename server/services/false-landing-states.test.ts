/**
 * A card whose work is on main must never read unpushed/unlanded:
 * a squash far back in history, and a repo whose origin is a public mirror.
 *
 * @covers LAND-05
 */
import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { squashLandedOnMain } from "./squash-landed";
import { publishedMainRef } from "../../scripts/lib/git/branch-status";
import { pushMainToOrigin } from "./main-on-origin";
import { gitEnv } from "../../tests/setup/bun-test-preload";

function git(cwd: string, ...args: string[]): string {
  const r = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@t.invalid", "-C", cwd, ...args], { stdout: "pipe", stderr: "pipe", env: gitEnv() });
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${new TextDecoder().decode(r.stderr)}`);
  return new TextDecoder().decode(r.stdout).trim();
}

let root: string;
let repo: string;
let origin: string;
let feature = "";

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "false-landing-"));
  origin = join(root, "origin.git");
  git(root, "init", "-q", "--bare", "-b", "main", origin);
  repo = join(root, "checkout");
  git(root, "clone", "-q", origin, repo);
  writeFileSync(join(repo, "a.txt"), "base\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "base");
  git(repo, "push", "-q", "origin", "HEAD:main");
  // The mirror moves on its own: a commit only origin has, so histories diverge.
  const other = join(root, "other");
  git(root, "clone", "-q", origin, other);
  writeFileSync(join(other, "snap.txt"), "snapshot\n");
  git(other, "add", "-A");
  git(other, "commit", "-q", "-m", "cleaned snapshot");
  git(other, "push", "-q", "origin", "HEAD:main");
  git(repo, "fetch", "-q", "origin");
  // A squash naming the card, then 600 commits on top of it.
  writeFileSync(join(repo, "feature.txt"), "feature\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "Feature (card abcd1234) (#1)");
  // The card's own branch commit differs from the squash (other content), so only the name can match.
  git(repo, "checkout", "-q", "-b", "card-branch", "HEAD~1");
  writeFileSync(join(repo, "branch-only.txt"), "own work\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "own work");
  feature = git(repo, "rev-parse", "HEAD");
  git(repo, "checkout", "-q", "main");
  // One fast-import process instead of 600 spawns: git spawning that often is too slow under load.
  const parent = git(repo, "rev-parse", "main");
  const stream = Array.from({ length: 600 }, (_, i) =>
    `commit refs/heads/main\ncommitter t <t@t.invalid> ${1800000000 + i} +0000\ndata 9\nfiller ${i % 10}\n${i === 0 ? `from ${parent}\n` : ""}\n`).join("");
  const imp = Bun.spawnSync(["git", "-C", repo, "fast-import", "--quiet"], { stdin: new TextEncoder().encode(stream), stdout: "pipe", stderr: "pipe", env: gitEnv() });
  if (imp.exitCode !== 0) throw new Error(new TextDecoder().decode(imp.stderr));
  git(repo, "reset", "-q", "--hard", "main");
});

afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("false landing states", () => {
  test("a squash named after the card far back in history still counts as landed", async () => {
    const ok = await squashLandedOnMain(repo, { taskId: "abcd1234-0000-4000-8000-000000000000", branchName: null, ownCommits: [feature] });
    expect(ok).toBe(true);
  });

  test("origin that does not publish main: local main is the truth and nothing is pushed", async () => {
    expect(await publishedMainRef(repo)).toBe("refs/remotes/origin/main");
    git(repo, "config", "topics.publishMain", "false");
    expect(await publishedMainRef(repo)).toBe("main");
    const before = git(origin, "rev-parse", "main");
    expect(await pushMainToOrigin(repo)).toEqual({ ok: true, pushed: 0 });
    expect(git(origin, "rev-parse", "main")).toBe(before);
  });
});
