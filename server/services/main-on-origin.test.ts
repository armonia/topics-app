/** Main on origin, fast-forward only.  @covers LAND-14 */
import { test, expect, describe } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { mainPushGit, pushMainToOrigin, sweepUnpushedMains } from "./main-on-origin";
import type { GitRunner } from "../../scripts/lib/git/own-commits";
import { gitEnv } from "../../tests/setup/bun-test-preload";

const git = (cwd: string, ...a: string[]) => {
  const r = spawnSync("git", ["-C", cwd, ...a], { encoding: "utf8", env: gitEnv() });
  if (r.status !== 0) throw new Error(`git ${a.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
};
function setup() {
  const root = mkdtempSync(join(tmpdir(), "mop-"));
  const origin = join(root, "origin.git"); const work = join(root, "work");
  spawnSync("git", ["init", "-q", "--bare", "-b", "main", origin], { env: gitEnv() });
  spawnSync("git", ["clone", "-q", origin, work], { env: gitEnv() });
  for (const [k, v] of [["user.email", "t@t"], ["user.name", "t"], ["commit.gpgsign", "false"], ["core.hooksPath", "/dev/null"]]) git(work, "config", k, v);
  git(work, "checkout", "-q", "-b", "main");
  writeFileSync(join(work, "a"), "1"); git(work, "add", "a"); git(work, "commit", "-qm", "one");
  git(work, "push", "-q", "origin", "main");
  return { root, origin, work };
}
const commit = (cwd: string, f: string) => { writeFileSync(join(cwd, f), f); git(cwd, "add", f); git(cwd, "commit", "-qm", f); };

describe("main su origin, solo fast-forward", () => {
  test("land locale avanti → push", async () => {
    const { root, origin, work } = setup();
    try {
      commit(work, "b"); commit(work, "c");
      const r = await pushMainToOrigin(work);
      expect(r).toEqual({ ok: true, pushed: 2 });
      expect(git(origin, "rev-parse", "main")).toBe(git(work, "rev-parse", "main"));
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  const clone = (root: string, origin: string, name: string) => {
    const dir = join(root, name);
    spawnSync("git", ["clone", "-q", origin, dir], { env: gitEnv() });
    for (const [k, v] of [["user.email", "t@t"], ["user.name", "t"], ["commit.gpgsign", "false"], ["core.hooksPath", "/dev/null"]]) git(dir, "config", k, v);
    return dir;
  };

  test("storie divergenti → si fonde origin/main e si spinge, senza forzare", async () => {
    const { root, origin, work } = setup();
    try {
      const other = clone(root, origin, "other");
      commit(other, "x"); git(other, "push", "-q", "origin", "main");
      commit(work, "y");
      const r = await pushMainToOrigin(work);
      expect(r.ok).toBe(true);
      expect(git(origin, "rev-parse", "main")).toBe(git(work, "rev-parse", "main"));
      expect(git(origin, "ls-tree", "--name-only", "main").split("\n")).toEqual(expect.arrayContaining(["x", "y"]));
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test("origin avanza fra la fusione locale e il push → il land arriva comunque su origin", async () => {
    const { root, origin, work } = setup();
    try {
      const other = clone(root, origin, "other");
      commit(work, "land");
      let raced = false;
      const run: GitRunner = (cwd, args) => {
        if (args[0] === "push" && !raced) { raced = true; commit(other, "late"); git(other, "push", "-q", "origin", "main"); }
        return mainPushGit(cwd, args);
      };
      const r = await pushMainToOrigin(work, run);
      expect(r.ok).toBe(true);
      expect(raced).toBe(true);
      git(work, "fetch", "-q", "origin", "main");
      expect(git(origin, "rev-parse", "main")).toBe(git(work, "rev-parse", "main"));
      expect(git(origin, "ls-tree", "--name-only", "main").split("\n")).toEqual(expect.arrayContaining(["land", "late"]));
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test("fusione in conflitto → niente push, main locale com'era, file nominati", async () => {
    const { root, origin, work } = setup();
    try {
      const other = clone(root, origin, "other");
      writeFileSync(join(other, "a"), "theirs"); git(other, "commit", "-qam", "t"); git(other, "push", "-q", "origin", "main");
      writeFileSync(join(work, "a"), "ours"); git(work, "commit", "-qam", "o");
      const localBefore = git(work, "rev-parse", "main"); const originBefore = git(origin, "rev-parse", "main");
      const r = await pushMainToOrigin(work);
      expect(r.ok).toBe(false);
      expect("reason" in r ? r.reason : "").toContain("conflitto nei file: a");
      expect(git(work, "rev-parse", "main")).toBe(localBefore);
      expect(git(work, "status", "--porcelain")).toBe("");
      expect(git(origin, "rev-parse", "main")).toBe(originBefore);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test("la spazzata riporta su origin e lo segnala", async () => {
    const { root, origin, work } = setup();
    try {
      commit(work, "z");
      const seen: Array<[string, number]> = [];
      await sweepUnpushedMains([work], (repo, n) => seen.push([repo, n]));
      expect(seen).toEqual([[work, 1]]);
      expect(git(origin, "rev-parse", "main")).toBe(git(work, "rev-parse", "main"));
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  // 25/11: eleven worktrees of one repo pushed the same main every sweep.
  const counting = () => {
    const pushes: string[] = [];
    const run: GitRunner = (cwd, args) => { if (args[0] === "push") pushes.push(cwd); return mainPushGit(cwd, args); };
    return { pushes, run };
  };

  test("worktree dello stesso repo: main si spinge una volta, e lo sanno tutte", async () => {
    const { root, origin, work } = setup();
    try {
      const sibling = join(root, "sibling");
      git(work, "worktree", "add", "-q", "-b", "feature", sibling);
      commit(work, "w");
      const { pushes, run } = counting();
      const seen: Array<[string, number]> = [];
      const out = await sweepUnpushedMains([work, sibling], (repo, n) => seen.push([repo, n]), run);
      expect(pushes).toEqual([work]);
      expect(seen).toEqual([[work, 1], [sibling, 0]]);
      expect(out).toEqual([{ repo: work, result: { ok: true, pushed: 1 } }]);
      expect(git(origin, "rev-parse", "main")).toBe(git(work, "rev-parse", "main"));
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test("un push rifiutato (hook di pre-push): un tentativo per repo, nessuna worktree avvisata", async () => {
    const { root, origin, work } = setup();
    try {
      const sibling = join(root, "sibling");
      git(work, "worktree", "add", "-q", "-b", "feature", sibling);
      const before = git(origin, "rev-parse", "main");
      commit(work, "h");
      // The test env switches git hooks off (GIT_CONFIG_*), so the refusal is the runner's.
      const pushes: string[] = [];
      const run: GitRunner = async (cwd, args) => {
        if (args[0] !== "push") return mainPushGit(cwd, args);
        pushes.push(cwd);
        return { code: 1, stdout: "", stderr: "STOP: push su main bloccato\nerror: failed to push some refs" };
      };
      const seen: string[] = [];
      const out = await sweepUnpushedMains([work, sibling], (repo) => seen.push(repo), run);
      expect(pushes).toEqual([work]);
      expect(seen).toEqual([]);
      expect(out).toHaveLength(1);
      expect(out[0].result).toMatchObject({ ok: false, reason: expect.stringContaining("STOP") });
      expect(git(origin, "rev-parse", "main")).toBe(before);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});

describe("pausa tra i repo", () => {
  test("tre repo distinti: tra un push e l'altro passa la pausa", async () => {
    // A runner that answers "unrelated repo" to every question: the push path ends at once, only the pause is measured.
    const run: GitRunner = async (cwd, args) => ({ code: args[0] === "rev-parse" ? 0 : 1, stdout: args[0] === "rev-parse" ? `/common/${cwd}` : "", stderr: "" });
    const t0 = Date.now();
    await sweepUnpushedMains(["r1", "r2", "r3"], () => {}, run, async () => "off" as const, 80);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(150);
    const t1 = Date.now();
    await sweepUnpushedMains(["r1", "r2", "r3"], () => {}, run, async () => "off" as const, 0);
    expect(Date.now() - t1).toBeLessThan(100);
  });
});
