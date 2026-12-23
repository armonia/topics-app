/**
 * EVERY AUTOMATIC ROAD THAT TAKES A FOLDER AWAY SAVES ITS COMMITS FIRST, on real
 * git and with the real manager: after a land, a losing attempt, a dispatcher
 * clean-up. None of them asks for it: the manager's `delete` does, for all.
 *
 * @covers WORKTREE-09
 */
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { slackMs } from "../../tests/helpers/time-slack";
import { gitEnv } from "../../tests/setup/bun-test-preload";
import { createTasksReap } from "../routes/tasks-reap";
import type { AppContext, Worktree } from "../types";
import type { ProjectStore } from "./project-store";
import { createFanOut } from "./task-dispatcher-fanout";
import { createWorktreeManager } from "./worktree-manager";
import type { WorktreeStore } from "./worktree-store";

setDefaultTimeout(slackMs(30_000));

describe("a folder taken away automatically leaves its lone commits under a ref", () => {
  let root: string, repo: string, wt: string, lone: string;
  let rows: Map<string, Worktree>;
  let comments: string[];
  let logged: string[];
  const savedRoot = process.env.TOPICS_WORKTREES_DIR;

  function git(cwd: string, ...args: string[]): { code: number; out: string } {
    const r = Bun.spawnSync(["git", "-C", cwd, "-c", "user.name=t", "-c", "user.email=t@t", ...args], { stdout: "pipe", stderr: "pipe", env: gitEnv() });
    return { code: r.exitCode, out: new TextDecoder().decode(r.stdout).trim() };
  }

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "salvage-roads-")));
    repo = join(root, "repo");
    wt = join(root, "worktrees", "proj", "wt");
    process.env.TOPICS_WORKTREES_DIR = join(root, "worktrees");
    mkdirSync(join(root, "worktrees", "proj"), { recursive: true });
    git(root, "init", "-q", "-b", "main", "repo");
    git(repo, "commit", "-q", "--allow-empty", "-m", "base");
    expect(git(repo, "worktree", "add", "-q", "-b", "topics/own", wt, "main").code).toBe(0);
    git(wt, "commit", "-q", "--allow-empty", "-m", "only here");
    lone = git(wt, "rev-parse", "HEAD").out;
    git(wt, "reset", "-q", "--hard", "HEAD~1");
    rows = new Map([["wt-1", {
      id: "wt-1", projectId: "proj-1", absPath: wt, branchName: "topics/own", mode: "branch", name: "wt", status: "ready", baseRef: "main",
      isPushed: false, branchRenamed: false, createdAt: "2026-12-01T00:00:00Z", updatedAt: "2026-12-01T00:00:00Z", errorMessage: null,
    } as unknown as Worktree]]);
    comments = [];
    logged = [];
  });
  afterEach(() => {
    if (savedRoot === undefined) delete process.env.TOPICS_WORKTREES_DIR; else process.env.TOPICS_WORKTREES_DIR = savedRoot;
    rmSync(root, { recursive: true, force: true });
  });

  function manager() {
    const worktreeStore = {
      get: (id: string) => rows.get(id) ?? null, delete: (id: string) => rows.delete(id), list: () => [...rows.values()],
      listNamesForProject: () => new Set<string>(),
    } as unknown as WorktreeStore;
    const projectStore = { get: () => ({ path: repo, id: "proj-1", name: "proj", slug: "proj" }) } as unknown as ProjectStore;
    return createWorktreeManager({ broadcastToAll: () => {} } as unknown as AppContext, { projectStore, worktreeStore }, {});
  }

  /** The task routes' reap, wired to the manager the way `boot/tasks-router.ts` wires it. */
  function reap() {
    const worktreeManager = manager();
    return createTasksReap({
      ctx: { worktreeManager },
      opts: {
        deleteTaskWorktree: () => worktreeManager.delete("wt-1"),
        taskWorktreeDirtProbe: async () => ({ ok: true, paths: [] }),
        taskBranchStatus: async () => "merged",
      },
      svc: { addComment: (c: { content: string }) => { comments.push(c.content); } },
      attempts: {}, broadcastToAll: () => {},
    } as unknown as Parameters<typeof createTasksReap>[0]);
  }

  const ROADS: [string, () => Promise<unknown>][] = [
    ["after a land", () => reap().reapAfterLand("task-1", "landed")],
    ["a losing attempt", () => reap().reapAttemptWorkspace({ worktreeId: "wt-1", topicId: null } as Parameters<ReturnType<typeof createTasksReap>["reapAttemptWorkspace"]>[0])],
    ["a dispatcher clean-up", async () => {
      const worktreeManager = manager();
      await createFanOut({ core: {
        deps: { deleteWorktree: async (id: string) => { await worktreeManager.delete(id); } },
        log: (...a: unknown[]) => { logged.push(a.map(String).join(" ")); },
      } } as unknown as Parameters<typeof createFanOut>[0]).cleanupWorktree("wt-1");
    }],
  ];

  for (const [name, take] of ROADS) {
    test(`${name}: the folder goes and the commit survives git gc`, async () => {
      await take();
      expect(existsSync(wt)).toBe(false);
      git(repo, "reflog", "expire", "--expire=now", "--expire-unreachable=now", "--all");
      expect(git(repo, "gc", "-q", "--prune=now").code).toBe(0);
      expect(git(repo, "for-each-ref", "--contains", lone, "--format=%(refname)").out).toStartWith("refs/topics/archive/salvage/wt-1/");
    });

    test(`${name}: the ref cannot be written, so folder, row and branch stay and the reason is told`, async () => {
      mkdirSync(join(repo, ".git", "refs", "topics"), { recursive: true });
      writeFileSync(join(repo, ".git", "refs", "topics", "archive"), "");
      const errors: string[] = [];
      const original = console.error;
      console.error = (...a: unknown[]) => { errors.push(a.map(String).join(" ")); };
      try { await take(); } finally { console.error = original; }
      expect(existsSync(wt)).toBe(true);
      expect(rows.has("wt-1")).toBe(true);
      expect(git(repo, "rev-parse", "--verify", "-q", "refs/heads/topics/own").code).toBe(0);
      expect([...comments, ...logged, ...errors].join("\n")).toContain("riferimento non scritto");
    });
  }

  test("a person's explicit discard asks nothing", async () => {
    expect(await manager().delete("wt-1", { discard: true })).toBe(true);
    expect(git(repo, "for-each-ref", "refs/topics").out).toBe("");
  });
});
