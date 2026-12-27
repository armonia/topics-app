/**
 * A card reopened while its folder is going away, on real git with the real manager: the folder is
 * already in the Trash and git still lists it on the card's branch. The card has to go on from its
 * own branch, never from main.
 *
 * @covers WORKTREE-22
 */
import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { slackMs } from "../../tests/helpers/time-slack";
import { gitEnv } from "../../tests/setup/bun-test-preload";
import type { AppContext, Worktree } from "../types";
import type { ProjectStore } from "./project-store";
import { probeResumeGit, resolveCarriedWorktree } from "./task-dispatcher-carryover";
import { reviveAgentWorktree } from "./worktree-for-agent";
import { createWorktreeManager, type WorktreeManager } from "./worktree-manager";
import { OWNER_LOCK_PREFIX } from "./worktree-owner";
import type { WorktreeStore } from "./worktree-store";

setDefaultTimeout(slackMs(60_000));

let root: string, repo: string, wt: string, manager: WorktreeManager, rows: Map<string, Worktree>;
const savedRoot = process.env.TOPICS_WORKTREES_DIR;

function git(cwd: string, ...args: string[]): string {
  const r = Bun.spawnSync(["git", "-C", cwd, "-c", "user.name=t", "-c", "user.email=t@t", ...args], { stdout: "pipe", stderr: "pipe", env: gitEnv() });
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.toString()}`);
  return r.stdout.toString().trim();
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "revive-registered-")));
  repo = join(root, "repo");
  wt = join(root, "worktrees", "proj", "own");
  process.env.TOPICS_WORKTREES_DIR = join(root, "worktrees");
  mkdirSync(join(root, "worktrees", "proj"), { recursive: true });
  git(root, "init", "-q", "--bare", "-b", "main", "origin.git");
  git(root, "init", "-q", "-b", "main", "repo");
  git(repo, "commit", "-q", "--allow-empty", "-m", "base");
  git(repo, "remote", "add", "origin", join(root, "origin.git"));
  git(repo, "push", "-q", "-u", "origin", "main");
  git(repo, "worktree", "add", "-q", "-b", "topics/own", wt, "main");
  writeFileSync(join(wt, "work.txt"), "work");
  git(wt, "add", "-A");
  git(wt, "commit", "-q", "-m", "work");
  rows = new Map([["wt-1", { id: "wt-1", projectId: "p", absPath: wt, branchName: "topics/own", mode: "branch", name: "own", status: "ready", baseRef: "main" } as unknown as Worktree]]);
  let made = 1;
  const store = {
    get: (id: string) => rows.get(id) ?? null,
    list: () => [...rows.values()],
    listNamesForProject: () => new Set([...rows.values()].map((r) => r.name)),
    delete: (id: string) => rows.delete(id),
    create: (input: Partial<Worktree>) => {
      if ([...rows.values()].some((r) => r.name === input.name)) throw new Error("UNIQUE constraint failed");
      const row = { id: `wt-${++made}`, status: "pending", ...input } as Worktree;
      rows.set(row.id, row);
      return row;
    },
    update: (id: string, patch: Partial<Worktree>) => {
      const row = { ...rows.get(id)!, ...patch };
      rows.set(id, row);
      return row;
    },
  } as unknown as WorktreeStore;
  const projectStore = { get: () => ({ path: repo, id: "p", name: "proj", slug: "proj" }) } as unknown as ProjectStore;
  manager = createWorktreeManager({ broadcastToAll: () => {} } as unknown as AppContext, { projectStore, worktreeStore: store }, {});
});
afterEach(() => {
  if (savedRoot === undefined) delete process.env.TOPICS_WORKTREES_DIR; else process.env.TOPICS_WORKTREES_DIR = savedRoot;
  rmSync(root, { recursive: true, force: true });
});

/** The next launch of the card, with the same collaborators as the boot. */
const relaunch = () => resolveCarriedWorktree({
  taskId: "card", projectStoreId: "p",
  attempts: { list: () => [{ idx: 1, state: "done", worktreeId: "wt-1", branch: "topics/own" }] } as never,
  createWorktree: async () => "restarted from main",
  worktreeBranch: (id) => rows.get(id)?.branchName ?? null,
  resumeProbe: ({ worktreeId, branch, baseBranch }) =>
    probeResumeGit({ repoPath: repo, worktreePath: rows.get(worktreeId!)?.absPath ?? null, branch, baseBranch, recordedBase: rows.get(worktreeId!)?.baseRef ?? null }),
  reviveWorktree: (projectStoreId, branch, opts) => reviveAgentWorktree({
    projectPath: () => repo, create: (input) => manager.create(input), awaitMaterialisation: manager.awaitMaterialisation,
  }, projectStoreId, branch, slackMs(30_000), opts),
});
const listed = () => git(repo, "worktree", "list", "--porcelain").includes("refs/heads/topics/own");

test("reopened while the cleanup is between the Trash and git: it goes on from its branch", async () => {
  const bin = join(root, "trash");
  let inTrash = () => {}, letGo = () => {};
  const gone = new Promise<void>((r) => { inTrash = r; });
  const go = new Promise<void>((r) => { letGo = r; });
  const cleaning = manager.delete("wt-1", { deleteBranch: false, toTrash: async (path) => { renameSync(path, bin); inTrash(); await go; return { ok: true, trashedTo: bin } as never; } });
  await gone;
  expect([existsSync(wt), listed()]).toEqual([false, true]);
  const carried = relaunch();
  await Bun.sleep(300);
  letGo();
  await cleaning;
  const got = await carried;
  expect(got).toMatchObject({ revived: true, carriedBranch: "topics/own" });
  expect(readFileSync(join(rows.get(got.worktreeId)!.absPath, "work.txt"), "utf8")).toBe("work");
});

test("the folder is gone and git never forgot it, under the lock Topics took: it goes on from its branch", async () => {
  git(repo, "worktree", "lock", "--reason", `${OWNER_LOCK_PREFIX}own`, wt);
  rmSync(wt, { recursive: true });
  rows.delete("wt-1");
  expect(listed()).toBe(true);
  const got = await relaunch();
  expect(got).toMatchObject({ revived: true, carriedBranch: "topics/own" });
  expect(readFileSync(join(rows.get(got.worktreeId)!.absPath, "work.txt"), "utf8")).toBe("work");
});

test.each([
  ["somebody else locked it", () => { git(repo, "worktree", "lock", "--reason", "mine", wt); rmSync(wt, { recursive: true }); }],
  ["its disk is not there", () => {
    const disk = join(root, "disk");
    mkdirSync(disk);
    git(repo, "worktree", "move", wt, join(disk, "own"));
    renameSync(disk, join(root, "unplugged"));
  }],
])("a branch that cannot be reopened is said on the card: %s", async (_why, lose) => {
  lose();
  rows.delete("wt-1");
  const got = await relaunch();
  expect(got.worktreeId).toBe("restarted from main");
  expect(got.cardNote).toContain("`topics/own`");
  expect(listed(), "the registration is not ours to take away").toBe(true);
});
