/**
 * The production checkout's `post-checkout`: a branch move in the main working
 * tree is undone and the command fails; a linked worktree is left alone, and
 * no commit ever lands on main. Real git, a test hooksPath.
 *
 * @covers RGATE-14
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gitEnv } from "../../tests/setup/bun-test-preload";

const HOOK = join(import.meta.dir, "live-checkout-post-checkout");
let base = "";
let live = "";
let wt = "";
let hooks = "";

function git(cwd: string, ...args: string[]) {
  const r = Bun.spawnSync(["git", "-C", cwd, "-c", "user.email=t@t", "-c", "user.name=t", "-c", `core.hooksPath=${hooks}`, ...args], { env: gitEnv({}), stdout: "pipe", stderr: "pipe" });
  return { code: r.exitCode, out: r.stdout.toString().trim(), err: r.stderr.toString() };
}

beforeAll(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "live-checkout-hook-")));
  live = join(base, "live");
  wt = join(base, "wt");
  hooks = join(base, "hooks");
  mkdirSync(hooks);
  copyFileSync(HOOK, join(hooks, "post-checkout"));
  mkdirSync(live);
  git(live, "init", "-q", "-b", "main");
  git(live, "commit", "-q", "--allow-empty", "-m", "base");
  git(live, "branch", "topics/card");
  git(live, "worktree", "add", "-q", wt, "-b", "topics/own");
});
afterAll(() => rmSync(base, { recursive: true, force: true }));

describe("live checkout post-checkout guard", () => {
  test("checkout of a card branch in the live checkout fails and HEAD is back on main", () => {
    const r = git(live, "checkout", "topics/card");
    expect(r.code).not.toBe(0);
    expect(r.err).toContain("production checkout");
    expect(git(live, "symbolic-ref", "--short", "HEAD").out).toBe("main");
  });

  test("a new branch and a detached HEAD are undone too, uncommitted work carried back", () => {
    writeFileSync(join(live, "wip.txt"), "x");
    expect(git(live, "switch", "-c", "topics/new").code).not.toBe(0);
    expect(git(live, "checkout", "--detach", "topics/card").code).not.toBe(0);
    expect(git(live, "symbolic-ref", "--short", "HEAD").out).toBe("main");
    expect(git(live, "status", "--porcelain").out).toContain("wip.txt");
  });

  test("main never gains a commit from the guard", () => {
    const before = git(live, "rev-parse", "main").out;
    git(live, "checkout", "topics/card");
    expect(git(live, "rev-parse", "main").out).toBe(before);
  });

  test("a linked worktree changes branch freely", () => {
    expect(git(wt, "checkout", "topics/card").code).toBe(0);
    expect(git(wt, "symbolic-ref", "--short", "HEAD").out).toBe("topics/card");
  });
});
