/**
 * EVERY AUTOMATIC ROAD THAT TAKES A FOLDER AWAY SAVES ITS COMMITS FIRST, on real
 * git and with the real manager: after a land, a losing attempt, a dispatcher
 * clean-up. None of them asks for it: the manager's `delete` does, for all.
 *
 * @covers WORKTREE-09
 */
import { fakeTrash } from "../../tests/helpers/fake-trash";
import { moveToTrashDir, type MoveToTrash } from "../../scripts/lib/git/trash";
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readServerSource } from "../../tests/helpers/server-source";
import { slackMs } from "../../tests/helpers/time-slack";
import { gitEnv } from "../../tests/setup/bun-test-preload";
import { createTasksReap } from "../routes/tasks-reap";
import type { AppContext, Worktree } from "../types";
import type { ProjectStore } from "./project-store";
import { createFanOut } from "./task-dispatcher-fanout";
import { defaultRunGit } from "../../scripts/lib/git/own-commits";
import { salvageCheckout } from "./worktree-gc-salvage";
import { createWorktreeManager } from "./worktree-manager";
import { readLockOffDisk } from "./worktree-owner";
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
  function reap(trash: MoveToTrash | null = fakeTrash) {
    const worktreeManager = manager();
    return createTasksReap({
      ctx: { worktreeManager },
      opts: {
        folderTrash: trash,
        deleteTaskWorktree: () => worktreeManager.delete("wt-1", { toTrash: trash }),
        taskWorktreeDirtProbe: async () => ({ ok: true, paths: [] }),
        taskBranchStatus: async () => "merged",
      },
      svc: { addComment: (c: { content: string }) => { comments.push(c.content); } },
      attempts: {}, broadcastToAll: () => {},
    } as unknown as Parameters<typeof createTasksReap>[0]);
  }

  /** The dispatcher's clean-up, wired the way `boot/dispatcher.ts` wires it. */
  async function dispatcherCleanup(trash: MoveToTrash | null): Promise<void> {
    const worktreeManager = manager();
    await createFanOut({ core: {
      deps: { deleteWorktree: async (id: string) => { await worktreeManager.delete(id, { toTrash: trash }); } },
      log: (...a: unknown[]) => { logged.push(a.map(String).join(" ")); },
    } } as unknown as Parameters<typeof createFanOut>[0]).cleanupWorktree("wt-1");
  }

  const ROADS: [string, () => Promise<unknown>][] = [
    ["after a land", () => reap().reapAfterLand("task-1", "landed")],
    ["a losing attempt", () => reap().reapAttemptWorkspace({ worktreeId: "wt-1", topicId: null } as Parameters<ReturnType<typeof createTasksReap>["reapAttemptWorkspace"]>[0])],
    ["a dispatcher clean-up", () => dispatcherCleanup(fakeTrash)],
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

  // The ends of a card and of a launch: the folder goes to the Trash, so a file only it had can be taken back.
  const ENDS: [string, (trash: MoveToTrash | null) => Promise<unknown>][] = [
    ["after a land", (trash) => reap(trash).reapAfterLand("task-1", "landed")],
    ["a losing attempt", (trash) => reap(trash).reapAttemptWorkspace({ taskId: "task-1", worktreeId: "wt-1", topicId: null } as Parameters<ReturnType<typeof createTasksReap>["reapAttemptWorkspace"]>[0])],
    ["a dispatcher clean-up", dispatcherCleanup],
  ];
  for (const [name, end] of ENDS) {
    /** An ignored file under a name that looks regenerable: neither git nor the older rule holds the folder for it. */
    const onlyHere = () => {
      writeFileSync(join(repo, ".git", "info", "exclude"), "out/\n");
      mkdirSync(join(wt, "out"));
      writeFileSync(join(wt, "out", "video.mp4"), "only here");
    };

    test(`${name}: the folder is in the Trash with the ignored file only it had, and git no longer lists it`, async () => {
      onlyHere();
      const bin = join(root, "Trash");
      await end(async (path) => moveToTrashDir(path, bin, false));
      expect(existsSync(wt)).toBe(false);
      expect(readFileSync(join(bin, "wt", "out", "video.mp4"), "utf8")).toBe("only here");
      expect(rows.has("wt-1")).toBe(false);
      expect(git(repo, "worktree", "list").out.split("\n")).toHaveLength(1);
      expect(git(repo, "rev-parse", "--verify", "-q", "refs/heads/topics/own").code).not.toBe(0);
      // Said only of a folder that stays, never at every close.
      expect(comments.filter((c) => c.includes("⚠️"))).toEqual([]);
    });

    for (const [how, trash, why] of [
      ["there is no Trash", null, "nessun Cestino"],
      ["the Trash refuses", async () => ({ ok: false, error: "disk" }), "Cestino: disk"],
      ["the Trash throws", async () => { throw new Error("gone"); }, "Cestino: gone"],
    ] as [string, MoveToTrash | null, string][]) {
      test(`${name}, ${how}: the card closes all the same, folder, row, branch and lock stay, and the card says why`, async () => {
        onlyHere();
        expect(git(repo, "worktree", "lock", "--reason", "topics:wt", wt).code).toBe(0);
        // Resolved, not thrown: whoever closes the card goes on.
        await end(trash);
        expect(readFileSync(join(wt, "out", "video.mp4"), "utf8")).toBe("only here");
        expect(rows.has("wt-1")).toBe(true);
        expect(git(repo, "rev-parse", "--verify", "-q", "refs/heads/topics/own").code).toBe(0);
        expect(readLockOffDisk(wt)).toMatchObject({ locked: true, lockReason: "topics:wt" });
        // A clean-up of the dispatcher has no reader on the card: its log says it.
        expect([...comments, ...logged].join("\n")).toContain(why);
      });
    }
  }

  const salvaged = () => git(repo, "for-each-ref", "--format=%(refname)", "refs/topics/archive/salvage").out.split("\n").filter(Boolean);
  /** What git itself would do to objects no ref reaches. */
  function prune(): void {
    git(repo, "reflog", "expire", "--expire=now", "--expire-unreachable=now", "--all");
    expect(git(repo, "gc", "-q", "--prune=now").code).toBe(0);
  }
  const alive = (sha: string) => git(repo, "cat-file", "-e", sha).code === 0;
  /** A commit made on a detached HEAD, which is still there: only the folder's HEAD names it. */
  function detachedCommit(cwd: string): string {
    expect(git(cwd, "switch", "-q", "--detach").code).toBe(0);
    git(cwd, "commit", "-q", "--allow-empty", "-m", "on a detached head");
    return git(cwd, "rev-parse", "HEAD").out;
  }

  test("a detached HEAD with a commit of its own, after a land: the commit survives git gc", async () => {
    const tip = detachedCommit(wt);
    await reap().reapAfterLand("task-1", "landed");
    expect(existsSync(wt)).toBe(false);
    prune();
    expect(alive(tip)).toBe(true);
    expect(alive(lone)).toBe(true);
  });

  test("the same without a reflog: HEAD itself names the commit", async () => {
    const tip = detachedCommit(wt);
    rmSync(join(repo, ".git", "worktrees", "wt", "logs"), { recursive: true });
    await reap().reapAfterLand("task-1", "landed");
    expect(existsSync(wt)).toBe(false);
    prune();
    expect(alive(tip)).toBe(true);
  });

  test("two folders detached on one commit, removed one after the other: it survives, under one ref", async () => {
    const tip = detachedCommit(wt);
    const twin = join(root, "worktrees", "proj", "twin");
    expect(git(repo, "worktree", "add", "-q", "--detach", twin, tip).code).toBe(0);
    rows.set("wt-2", { ...rows.get("wt-1")!, id: "wt-2", absPath: twin, branchName: null, mode: "detached", name: "twin" } as unknown as Worktree);
    const m = manager();
    expect(await m.delete("wt-1")).toBe(true);
    expect(salvaged()).toHaveLength(1);
    expect(await m.delete("wt-2")).toBe(true);
    expect(existsSync(twin)).toBe(false);
    expect(salvaged()).toHaveLength(1);
    prune();
    expect(alive(tip)).toBe(true);
  });

  test("asked from inside the folder it still sees the loss, and asked again it writes nothing more", async () => {
    const tip = detachedCommit(wt);
    expect(await salvageCheckout(wt, wt, defaultRunGit)).toBeNull();
    expect(salvaged()).toHaveLength(1);
    expect(git(repo, "for-each-ref", "--contains", tip, "--format=%(refname)").out).toBe(salvaged()[0]!);
    for (const from of [repo, wt, repo]) expect(await salvageCheckout(wt, from, defaultRunGit)).toBeNull();
    expect(salvaged()).toHaveLength(1);
  });

  test("a ref written that holds nothing keeps the folder", async () => {
    detachedCommit(wt);
    // `rev-list` answers as if the archive had not taken: the same question must be asked again after writing.
    const first = await defaultRunGit(repo, ["rev-list", "--parents", "-1", lone]);
    const why = await salvageCheckout(wt, repo, async (cwd, args) => args.includes("rev-list") ? first : defaultRunGit(cwd, args));
    expect(why).toContain("riferimento non verificato");
  });

  test("an ignored file only the folder has keeps it after a land, and the card says which", async () => {
    writeFileSync(join(repo, ".git", "info", "exclude"), ".env\n");
    writeFileSync(join(wt, ".env"), "KEY=1\n");
    await reap().reapAfterLand("task-1", "landed");
    expect(existsSync(join(wt, ".env"))).toBe(true);
    expect(rows.has("wt-1")).toBe(true);
    expect(comments.join("\n")).toContain("file ignorato suo: .env");
    // The same file in the main checkout is a copy: nothing is lost.
    writeFileSync(join(repo, ".env"), "KEY=1\n");
    await reap().reapAfterLand("task-1", "landed");
    expect(existsSync(wt)).toBe(false);
  });

  test("a submodule's own repository keeps the folder after a land, and the card says so", async () => {
    mkdirSync(join(repo, ".git", "worktrees", "wt", "modules", "lib"), { recursive: true });
    await reap().reapAfterLand("task-1", "landed");
    expect(existsSync(wt)).toBe(true);
    expect(comments.join("\n")).toContain("sottomodulo nella cartella");
  });

  test("a person's explicit discard asks nothing", async () => {
    expect(await manager().delete("wt-1", { discard: true })).toBe(true);
    expect(git(repo, "for-each-ref", "refs/topics").out).toBe("");
  });
});

/**
 * The two boots cannot be imported by a test (they start the server), so their
 * wiring is read from source, like `wake-beat.wiring.test.ts` does. Detach either
 * line, or pass it `discard`, and one of these goes red.
 */
describe("the boots hand these removals to the manager's delete, with no discard", () => {
  test("after a land, to the Trash (boot/tasks-router.ts)", () => {
    expect(readServerSource()).toContain("const cardTrash = folderTrash(ctx.db);");
    expect(readServerSource()).toMatch(
      /folderTrash: cardTrash,\s*deleteTaskWorktree: async \(taskId\) => \{\s*const wt = worktreeOfTask\(taskId\);\s*if \(!wt\) return false;\s*return ctx\.worktreeManager\.delete\(wt\.id, \{ toTrash: cardTrash \}\);\s*\}/,
    );
  });
});
