/**
 * @covers GITISO-01
 */
import { describe, test, expect } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync, realpathSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { photographWork } from "../../server/services/land-carry";
import { withWorktreeIndex } from "../../server/services/turn-checkpoints";
import { commitWorktreeResidue } from "../../scripts/lib/git/worktree-residue";
import { worktreeDirtProbe, amendWithStagedRewrite } from "../../server/services/task-automerge";
import { snapshotParentAsBundle } from "../../server/lib/subagent-bundle";
import { createFilesRouter } from "../../server/routes/files";
import { gitEnv } from "../setup/bun-test-preload";
import { runGit } from "../../scripts/lib/git/run-git";
import { runBounded } from "../../scripts/lib/git/bounded-spawn";

const g = (cwd: string, ...a: string[]) => execFileSync("git", ["-C", cwd, ...a], { encoding: "utf8", env: gitEnv() });

/** A parent repo (NOT the home directory) with a worktree-looking folder inside it that has no `.git`. */
function fixture() {
  const parent = realpathSync(mkdtempSync(join(tmpdir(), "git-iso-")));
  g(parent, "init", "-q");
  writeFileSync(join(parent, "a.txt"), "a");
  g(parent, "-c", "user.name=t", "-c", "user.email=t@t", "add", "-A");
  g(parent, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init");
  const wt = join(parent, "worktrees", "broken");
  mkdirSync(wt, { recursive: true });
  writeFileSync(join(wt, "work.txt"), "work");
  writeFileSync(join(parent, "untracked.txt"), "u");
  const objects = () => g(parent, "count-objects", "-v");
  return { parent, wt, before: objects(), objects, lock: () => existsSync(join(parent, ".git", "index.lock")) };
}

const router = createFilesRouter({
  readJSON: (req: Request) => req.json(),
  json: (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } }),
  errorResponse: (status: number, msg: string) => new Response(JSON.stringify({ error: msg }), { status }),
  resolveProjectPath: (p: string) => p,
} as never);

describe("git-isolation", () => {
  test("every server runner refuses a worktree without .git and leaves the parent repo untouched", async () => {
    const f = fixture();
    try {
      const run = (cwd: string, args: string[], o?: { env?: Record<string, string> }) => runGit(cwd, args, { timeoutMs: 30000, identity: true, ...(o?.env ? { env: o.env } : {}) });
      expect(await photographWork(run, f.wt, "t1")).toBeNull();
      await expect(withWorktreeIndex(f.wt, async () => 1)).rejects.toThrow();
      expect((await commitWorktreeResidue(f.wt)).ok).toBe(false);
      expect(await snapshotParentAsBundle({ repoPath: f.wt, snapshotBranch: "snap-iso" })).toBeNull();
      expect(await amendWithStagedRewrite(f.wt)).toBe(false);
      const url = new URL("http://x/api/git/stage-all");
      const res = await router(new Request(url, { method: "POST", body: JSON.stringify({ path: f.wt }), headers: { "content-type": "application/json" } }), url, url.pathname, "POST");
      expect(res!.status).toBeGreaterThanOrEqual(400);
      const probe = await worktreeDirtProbe(f.wt);
      expect(probe.ok).toBe(false);
      expect(probe.noGit).toBe(true);
      expect(f.objects()).toBe(f.before);
      expect(f.lock()).toBe(false);
      expect(g(f.parent, "status", "--porcelain")).toContain("?? untracked.txt");
      expect(g(f.parent, "status", "--porcelain")).not.toContain("A  ");
    } finally {
      rmSync(f.parent, { recursive: true, force: true });
    }
  });
});

describe("git-isolation: worktree sweep", () => {
  test("a worktree without .git is reported as broken and left alone", async () => {
    const { sweepWorktrees } = await import("../../server/services/worktree-gc");
    const f = fixture();
    const logs: string[] = [];
    const reaped: string[] = [];
    try {
      const wt = { id: "w1", projectId: "p", absPath: f.wt, branchName: "topics/broken", mode: "branch" };
      const s = await sweepWorktrees({
        listWorktrees: () => [wt],
        resolveTask: () => ({ taskId: null }),
        isBusy: () => false,
        diskPresent: (p: string) => existsSync(p),
        realDirt: (p: string) => worktreeDirtProbe(p),
        branchStatus: async () => "merged",
        reap: async (id: string) => { reaped.push(id); return true; },
        freeCheckout: async (id: string) => { reaped.push(id); return true; },
        noteOnTask: () => {},
        log: (m: string) => logs.push(m),
      } as never);
      expect(reaped).toEqual([]);
      expect(s.keptReasons["worktree rotto: manca .git"]).toBe(1);
      expect(logs.some((l) => l.includes("non ha .git"))).toBe(true);
      expect(existsSync(join(f.wt, "work.txt"))).toBe(true);
    } finally {
      rmSync(f.parent, { recursive: true, force: true });
    }
  });
});

describe("git-isolation: ceiling at the spawn point", () => {
  test("add, commit, reset --hard and merge through the real runners leave the parent repo untouched", async () => {
    const { wt, parent, objects, before, lock } = fixture();
    const headBefore = g(parent, "rev-parse", "HEAD").trim();
    const calls: string[][] = [
      ["add", "-A"],
      ["commit", "-m", "x", "--allow-empty"],
      ["reset", "--hard"],
      ["merge", "HEAD"],
      ["cherry-pick", "HEAD"],
    ];
    for (const args of calls) {
      const r = await runGit(wt, args, { timeoutMs: 20_000, identity: true });
      expect(r.code).not.toBe(0);
      const b = await runBounded(["git", ...args], { cwd: wt, stderr: "pipe", timeoutMs: 20_000 });
      expect(b.exitCode).not.toBe(0);
    }
    expect(objects()).toBe(before);
    expect(lock()).toBe(false);
    expect(g(parent, "rev-parse", "HEAD").trim()).toBe(headBefore);
    expect(g(parent, "status", "--porcelain")).toContain("?? untracked.txt");
    expect(readFileSync(join(parent, "a.txt"), "utf8")).toBe("a");
  });

  test("a project folder that is a subfolder of a bigger repo (no worktrees dir) still writes", async () => {
    const { parent } = fixture();
    const sub = join(parent, "packages", "app");
    mkdirSync(sub, { recursive: true });
    writeFileSync(join(sub, "f.txt"), "f");
    const r = await runGit(sub, ["add", "-A", "--", "."], { timeoutMs: 20_000 });
    expect(r.code).toBe(0);
  });
});
