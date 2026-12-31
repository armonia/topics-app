/** What main took back is not «merged», and no sweep reads it as on main.  @covers LAND-35 */
import { test, expect } from "bun:test";
import { mkdtempSync, writeFileSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { commitStatusFromRepo } from "../../scripts/lib/git/branch-status";
import { outsideOrUndone, workOnMain, workOnPublishedMain } from "./work-on-main";
import { gitEnv } from "../../tests/setup/bun-test-preload";

function git(cwd: string, ...args: string[]): string {
  const r = Bun.spawnSync(["git", ...args], { cwd, env: gitEnv() });
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.toString()}`);
  return r.stdout.toString().trim();
}

/** Two commits of a branch on one file, landed by a merge. */
function landedBranch() {
  const root = mkdtempSync(join(tmpdir(), "work-on-main-"));
  const repo = join(root, "repo");
  git(root, "init", "-q", "-b", "main", repo);
  git(repo, "config", "user.email", "t@t.t");
  git(repo, "config", "user.name", "t");
  const commit = (file: string, text: string, message: string) => {
    writeFileSync(join(repo, file), text);
    git(repo, "add", "-A"); git(repo, "commit", "-q", "-m", message);
  };
  commit("base.txt", "base\n", "base");
  git(repo, "switch", "-q", "-c", "work");
  commit("work.txt", "one\n", "first");
  commit("work.txt", "one\ntwo\n", "second");
  const tip = git(repo, "rev-parse", "HEAD");
  git(repo, "switch", "-q", "main");
  git(repo, "merge", "-q", "--no-ff", "work", "-m", "merge task x");
  return { repo, tip, commit, done: () => rmSync(root, { recursive: true, force: true }) };
}

test("on main, and still after other work there → there", async () => {
  const c = landedBranch();
  try {
    c.commit("other.txt", "other\n", "someone else");
    expect(await workOnMain(c.repo, c.tip, "main")).toBe("there");
    expect(await commitStatusFromRepo(c.repo, c.tip, "main")).toBe("merged");
    expect(await outsideOrUndone(null, c.repo, c.tip)).toBeNull();
  } finally { c.done(); }
});

test("a branch of two commits reverted → reverted, gone, outside for a sweep", async () => {
  const c = landedBranch();
  try {
    git(c.repo, "revert", "--no-edit", "-m", "1", "HEAD");
    expect(await commitStatusFromRepo(c.repo, c.tip, "main")).toBe("reverted");
    expect(await workOnMain(c.repo, c.tip, "main")).toBe("gone");
    expect(await outsideOrUndone(null, c.repo, c.tip)).toBe(c.tip);
  } finally { c.done(); }
});

test("the card's own lines rewritten by main since → later work, not an undo", async () => {
  const c = landedBranch();
  try {
    c.commit("work.txt", "one\nsomething else\n", "rewrite");
    expect(await workOnMain(c.repo, c.tip, "main")).toBe("there");
  } finally { c.done(); }
});

test("one line of the work removed by hand → gone", async () => {
  const c = landedBranch();
  try {
    c.commit("work.txt", "one\n", "take the second line back");
    expect(await workOnMain(c.repo, c.tip, "main")).toBe("gone");
    expect(await outsideOrUndone(null, c.repo, c.tip)).toBe(c.tip);
  } finally { c.done(); }
});

test("a commit git does not have → unclear", async () => {
  const c = landedBranch();
  try {
    expect(await workOnMain(c.repo, "0".repeat(40), "main")).toBe("unclear");
  } finally { c.done(); }
});

test("an origin that does not answer → unclear, and no sweep reads it either way", async () => {
  const c = landedBranch();
  try {
    expect(await workOnPublishedMain(c.repo, c.tip)).toBe("there");
    git(c.repo, "remote", "add", "origin", join(c.repo, "..", "gone.git"));
    expect(await workOnPublishedMain(c.repo, c.tip)).toBe("unclear");
    expect(await outsideOrUndone(null, c.repo, c.tip)).toBeUndefined();
    // A repo whose origin does not take this main is judged on its own.
    git(c.repo, "config", "topics.publishMain", "false");
    expect(await workOnPublishedMain(c.repo, c.tip)).toBe("there");
  } finally { c.done(); }
});

/** A branch that brought an image, landed by a merge; the bytes carry a NUL, as an image does. */
test("an image of the work updated again by another card → there; put back as before → gone", async () => {
  const c = landedBranch();
  try {
    c.commit("shot.png", "\0before", "the image as it was");
    git(c.repo, "switch", "-q", "-c", "image");
    c.commit("shot.png", "\0the card's", "the card's image");
    const tip = git(c.repo, "rev-parse", "HEAD");
    git(c.repo, "switch", "-q", "main");
    git(c.repo, "merge", "-q", "--no-ff", "image", "-m", "merge task y");
    c.commit("shot.png", "\0another card's", "another card updates it");
    expect(await workOnMain(c.repo, tip, "main")).toBe("there");
    c.commit("shot.png", "\0before", "back as it was");
    expect(await workOnMain(c.repo, tip, "main")).toBe("gone");
  } finally { c.done(); }
});
