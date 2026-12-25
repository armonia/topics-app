/**
 * WHAT ONLY THE FOLDER REMEMBERS, on real git and with the real manager: commits
 * its reflog alone reaches, the autostash of a stopped rebase, a submodule. And
 * the list-only mode, where nothing goes at all.
 *
 * @covers WORKTREE-09
 * @covers WORKTREE-10
 */
import { fakeTrash } from "../../tests/helpers/fake-trash";
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TASKS_DDL, TASKS_FK_STUBS_DDL, TASK_LABELS_DDL } from "../db/test-schema";
import { slackMs } from "../../tests/helpers/time-slack";
import { gitEnv } from "../../tests/setup/bun-test-preload";
import type { AppContext, Worktree } from "../types";
import type { ProjectStore } from "./project-store";
import { createTaskService } from "./tasks";
import { createWorktreeGcRunner, type WorktreeGcDeps } from "./worktree-gc-runner";
import { createWorktreeManager } from "./worktree-manager";
import type { WorktreeStore } from "./worktree-store";

setDefaultTimeout(slackMs(30_000));

function git(cwd: string, ...args: string[]): { code: number; out: string } {
  const r = Bun.spawnSync(["git", "-C", cwd, "-c", "protocol.file.allow=always", ...args], { stdout: "pipe", stderr: "pipe", env: gitEnv() });
  return { code: r.exitCode, out: new TextDecoder().decode(r.stdout).trim() };
}

describe("the GC and the work only a folder remembers", () => {
  let root: string, repo: string, wt: string, db: Database;
  let rows: Map<string, Worktree>;
  const savedRoot = process.env.TOPICS_WORKTREES_DIR;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "gc-no-loss-")));
    repo = join(root, "repo");
    process.env.TOPICS_WORKTREES_DIR = join(root, "worktrees");
    wt = join(root, "worktrees", "proj", "wt");
    mkdirSync(join(root, "worktrees", "proj"), { recursive: true });
    newRepo("repo");
    commit(repo, "base.txt");
    db = new Database(":memory:");
    db.run("CREATE TABLE topics (id TEXT PRIMARY KEY, effort TEXT, session_key TEXT, worktree_id TEXT, project_path TEXT, archived INTEGER NOT NULL DEFAULT 1)");
    db.run(TASKS_DDL);
    db.run(TASKS_FK_STUBS_DDL);
    db.run(TASK_LABELS_DDL);
    db.run("CREATE TABLE messages (session_key TEXT, timestamp TEXT)");
    rows = new Map();
  });
  afterEach(() => {
    db.close();
    if (savedRoot === undefined) delete process.env.TOPICS_WORKTREES_DIR; else process.env.TOPICS_WORKTREES_DIR = savedRoot;
    rmSync(root, { recursive: true, force: true });
  });

  function newRepo(name: string): string {
    expect(git(root, "init", "-q", "-b", "main", name).code).toBe(0);
    git(join(root, name), "config", "user.email", "t@t.t");
    git(join(root, name), "config", "user.name", "t");
    return join(root, name);
  }

  function commit(cwd: string, file: string): string {
    writeFileSync(join(cwd, file), `${file}\n`);
    git(cwd, "add", "-A");
    expect(git(cwd, "commit", "-q", "-m", `add ${file}`).code).toBe(0);
    return git(cwd, "rev-parse", "HEAD").out;
  }

  /** The folder of a row on `topics/own`, no card. */
  function mount(): void {
    expect(git(repo, "worktree", "add", "-q", "-b", "topics/own", wt, "main").code).toBe(0);
    rows.set("wt-1", {
      id: "wt-1", projectId: "proj-1", absPath: wt, branchName: "topics/own", mode: "branch", name: "wt", status: "ready", baseRef: "main",
      isPushed: false, branchRenamed: false, createdAt: "2026-12-01T00:00:00Z", updatedAt: "2026-12-01T00:00:00Z", errorMessage: null,
    } as unknown as Worktree);
  }

  function runner(over: Partial<WorktreeGcDeps> = {}) {
    const store = {
      get: (id: string) => rows.get(id) ?? null, delete: (id: string) => rows.delete(id), list: () => [...rows.values()],
      listNamesForProject: () => new Set<string>(),
    } as unknown as WorktreeStore;
    const projectStore = { get: () => ({ path: repo, id: "proj-1", name: "proj", slug: "proj" }) } as unknown as ProjectStore;
    let n = 0;
    return createWorktreeGcRunner({
      db,
      worktreeStore: store as unknown as WorktreeGcDeps["worktreeStore"],
      trash: fakeTrash,
      worktreeManager: createWorktreeManager({ broadcastToAll: () => {} } as unknown as AppContext, { projectStore, worktreeStore: store }, {}),
      projectStore: { get: () => ({ path: repo }) },
      getTopicBySessionKey: () => null,
      resolveTopicCwd: () => null,
      svc: createTaskService(db, { now: () => new Date().toISOString(), uuid: () => `id-${++n}` }),
      broadcast: () => {},
      isInFlight: () => false,
      worktreeOfTask: () => null,
      deliveryIsOnMain: async () => null,
      previewList: () => [],
      previewTeardown: async () => {},
      readProcesses: async () => [],
      liveCwds: () => [],
      settings: () => ({ abandonDays: 7, gcForeign: "off", maxPerProject: 50 }),
      ...over,
    });
  }

  /** What git itself would do to objects no ref reaches. */
  function pruneEverything(): void {
    git(repo, "reflog", "expire", "--expire=now", "--expire-unreachable=now", "--all");
    expect(git(repo, "gc", "-q", "--prune=now").code).toBe(0);
  }

  const planned = async (gc: ReturnType<typeof runner>) => (await gc.planWorktreeGc())!.entries.find((e) => e.rowId === "wt-1")?.planned;

  /** A commit made on a detached HEAD, then left behind for another branch. */
  function reflogOnlyCommit(): string {
    mount();
    git(wt, "switch", "-q", "-c", "other");
    commit(wt, "on-other.txt");
    git(wt, "switch", "-q", "--detach");
    const lone = commit(wt, "lone.txt");
    expect(git(wt, "switch", "-q", "other").code).toBe(0);
    expect(git(repo, "for-each-ref", "--contains", lone).out).toBe("");
    return lone;
  }

  test("a commit only the folder's reflog reaches: the folder goes, the commit survives git gc", async () => {
    const lone = reflogOnlyCommit();
    await runner().runWorktreeGc();
    expect(existsSync(wt)).toBe(false);
    pruneEverything();
    expect(git(repo, "show", `${lone}:lone.txt`).out).toBe("lone.txt");
    expect(git(repo, "for-each-ref", "--format=%(refname)", "--contains", lone).out).toStartWith("refs/topics/archive/salvage/wt-1/");
  });

  test("a rebase stopped with --autostash: the folder goes, the unsaved change survives git gc", async () => {
    mount();
    commit(wt, "work.txt");
    expect(git(repo, "merge", "-q", "--ff-only", "topics/own").code).toBe(0);
    writeFileSync(join(wt, "base.txt"), "not saved yet\n");
    git(wt, "rebase", "--autostash", "--exec", "false", "HEAD~1");
    expect(git(wt, "status", "--porcelain").out).toBe("");
    const stash = readFileSync(git(wt, "rev-parse", "--path-format=absolute", "--git-path", "rebase-merge/autostash").out, "utf8").trim();
    await runner().runWorktreeGc();
    expect(existsSync(wt)).toBe(false);
    pruneEverything();
    expect(git(repo, "show", `${stash}:base.txt`).out).toBe("not saved yet");
  });

  test("a ref only the folder has (refs/worktree): its commit survives git gc", async () => {
    mount();
    const lone = commit(wt, "lone.txt");
    git(wt, "update-ref", "refs/worktree/mine", lone);
    git(wt, "reset", "-q", "--hard", "HEAD~1");
    rmSync(git(wt, "rev-parse", "--path-format=absolute", "--git-path", "logs/HEAD").out);
    await runner().runWorktreeGc();
    expect(existsSync(wt)).toBe(false);
    pruneEverything();
    expect(git(repo, "cat-file", "-e", lone).code).toBe(0);
  });

  for (const left of [false, true]) {
    test(`a submodule with a commit on a branch of its own${left ? ", the folder since moved to a branch without it" : ""}: the folder stays and the plan says why`, async () => {
      commit(newRepo("lib"), "lib.txt");
      git(repo, "switch", "-q", "-c", "with-lib");
      expect(git(repo, "submodule", "add", "-q", join(root, "lib"), "lib").code).toBe(0);
      git(repo, "commit", "-q", "-m", "add lib");
      git(repo, "switch", "-q", "main");
      if (!left) git(repo, "merge", "-q", "--ff-only", "with-lib");
      mount();
      if (left) git(wt, "switch", "-q", "--detach", "with-lib");
      expect(git(wt, "submodule", "update", "-q", "--init").code).toBe(0);
      const sub = join(wt, "lib");
      git(sub, "config", "user.email", "t@t.t");
      git(sub, "config", "user.name", "t");
      const pinned = git(sub, "rev-parse", "HEAD").out;
      git(sub, "switch", "-q", "-c", "mine");
      const lone = commit(sub, "mine.txt");
      git(sub, "checkout", "-q", "--detach", pinned);
      if (left) {
        rmSync(sub, { recursive: true, force: true });
        git(wt, "switch", "-q", "topics/own");
      }
      expect(git(wt, "status", "--porcelain").out).toBe("");
      const gc = runner();
      expect(await planned(gc)).toMatchObject({ action: "keep", reason: "sottomodulo nella cartella: i suoi commit stanno solo lì" });
      await gc.runWorktreeGc();
      expect(existsSync(wt)).toBe(true);
      const objects = join(git(wt, "rev-parse", "--absolute-git-dir").out, "modules", "lib", "objects");
      expect(existsSync(join(objects, lone.slice(0, 2), lone.slice(2)))).toBe(true);
    });
  }

  test("the archive ref cannot be written: the folder stays, the plan says why, and it goes once it can", async () => {
    const lone = reflogOnlyCommit();
    // A file where the salvage refs should go: git cannot create anything under it.
    mkdirSync(join(repo, ".git", "refs", "topics", "archive"), { recursive: true });
    const inTheWay = join(repo, ".git", "refs", "topics", "archive", "salvage");
    writeFileSync(inTheWay, "");
    const gc = runner();
    await gc.runWorktreeGc();
    expect(existsSync(wt)).toBe(true);
    expect(git(repo, "cat-file", "-e", lone).code).toBe(0);
    expect(await planned(gc)).toMatchObject({ action: "keep", reason: "commit solo di questa cartella non archiviati: riferimento non scritto" });
    rmSync(inTheWay);
    await gc.runWorktreeGc();
    expect(existsSync(wt)).toBe(false);
  });

  test("list only: the plan is worked out, no folder goes and no ref is written; switched off, the same folder goes", async () => {
    reflogOnlyCommit();
    let listOnly = true;
    const gc = runner({ settings: () => ({ abandonDays: 7, gcForeign: "merged", maxPerProject: 0, listOnly }) });
    const refs = git(repo, "for-each-ref").out;
    const s = await gc.runWorktreeGc();
    expect(await gc.enforceCap()).toBe(0);
    expect(s).toMatchObject({ listOnly: true, reaped: 0, freed: 0, kept: 1, keptReasons: { "solo elenco: si toglierebbe": 1 } });
    expect(existsSync(wt)).toBe(true);
    expect(rows.size).toBe(1);
    expect(git(repo, "for-each-ref").out).toBe(refs);
    listOnly = false;
    await gc.runWorktreeGc();
    expect(existsSync(wt)).toBe(false);
  });
});
