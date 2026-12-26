/**
 * A squash-merged branch goes away, and in no case does work go with it: every
 * case runs the real runner and the real worktree manager on a temporary repo.
 *
 * @covers WORKTREE-09
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { TASKS_DDL, TASKS_FK_STUBS_DDL, TASK_LABELS_DDL } from "../db/test-schema";
import type { AppContext, Worktree } from "../types";
import type { ProjectStore } from "./project-store";
import { squashRepo, type SquashedPr, type SquashRepo } from "./merged-pr.harness";
import { createTaskService } from "./tasks";
import { createWorktreeGcRunner, type WorktreeGcDeps } from "./worktree-gc-runner";
import { createWorktreeManager } from "./worktree-manager";
import { toPlanPayload } from "./worktree-plan-payload";
import type { WorktreeStore } from "./worktree-store";

describe("the leftover branches of squash-merged pull requests", () => {
  let fx: SquashRepo, db: Database, pr: SquashedPr, rows: Map<string, Worktree>, wt: string;
  const savedRoot = process.env.TOPICS_WORKTREES_DIR;

  beforeEach(() => {
    fx = squashRepo();
    const root = join(realpathSync(fx.dir), "worktrees");
    process.env.TOPICS_WORKTREES_DIR = root;
    wt = join(root, "proj", "wt");
    mkdirSync(join(root, "proj"), { recursive: true });
    db = new Database(":memory:");
    db.run("CREATE TABLE topics (id TEXT PRIMARY KEY, effort TEXT, session_key TEXT, worktree_id TEXT, project_path TEXT, archived INTEGER NOT NULL DEFAULT 1)");
    for (const ddl of [TASKS_DDL, TASKS_FK_STUBS_DDL, TASK_LABELS_DDL]) db.run(ddl);
    db.run("CREATE TABLE messages (session_key TEXT, timestamp TEXT)");
    db.run(`CREATE TABLE task_comments (
      id TEXT PRIMARY KEY, task_id TEXT NOT NULL, author TEXT NOT NULL DEFAULT 'user',
      content TEXT NOT NULL, mentions TEXT, media TEXT, created_at TEXT NOT NULL,
      kind TEXT NOT NULL DEFAULT 'comment', message_id TEXT
    )`);
    rows = new Map();
    pr = fx.squashedBranch();
  });
  afterEach(() => {
    db.close();
    if (savedRoot === undefined) delete process.env.TOPICS_WORKTREES_DIR; else process.env.TOPICS_WORKTREES_DIR = savedRoot;
    fx.dispose();
  });

  function runner(over: Partial<WorktreeGcDeps> = {}) {
    const store = {
      get: (id: string) => rows.get(id) ?? null, delete: (id: string) => rows.delete(id), list: () => [...rows.values()],
      listNamesForProject: () => new Set<string>(),
    } as unknown as WorktreeStore;
    const project = { path: fx.repo, id: "proj-1", name: "proj", slug: "proj" };
    const projectStore = { get: () => project, list: () => [project] } as unknown as ProjectStore;
    let n = 0;
    return createWorktreeGcRunner({
      db,
      worktreeStore: store as unknown as WorktreeGcDeps["worktreeStore"],
      worktreeManager: createWorktreeManager({ broadcastToAll: () => {} } as unknown as AppContext, { projectStore, worktreeStore: store }, {}),
      projectStore: projectStore as unknown as WorktreeGcDeps["projectStore"],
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
      mergedPrLookup: fx.lookupOf(pr),
      mergedPrIndex: fx.indexOf(pr),
      ...over,
    });
  }
  const sweep = async (over: Partial<WorktreeGcDeps> = {}) => (await runner(over).runWorktreeGc())!;

  /** The content still reachable: on disk in the folder, or under a ref (stash included). */
  const kept = (file: string): boolean => existsSync(join(wt, file)) || fx.git("log", "--all", "--format=%H", "--", file) !== "";

  /** The folder of the card's branch, its row and its closed card. */
  function mount(): void {
    fx.git("worktree", "add", "-q", wt, pr.branch);
    rows.set("wt-1", {
      id: "wt-1", projectId: "proj-1", absPath: wt, branchName: pr.branch, mode: "branch", name: "wt", status: "ready", baseRef: "main",
      isPushed: false, branchRenamed: false, createdAt: "2026-12-01T00:00:00Z", updatedAt: "2026-12-01T00:00:00Z", errorMessage: null,
    } as unknown as Worktree);
  }
  const inFolder = (...args: string[]) => fx.git("-C", wt, ...args);

  test("merged and untouched since: the branch goes, its tip stays under an archive ref", async () => {
    expect((await sweep()).leftoverBranches).toEqual([pr.branch]);
    expect(fx.branchExists(pr.branch)).toBe(false);
    expect(fx.git("for-each-ref", "--contains", pr.tip, "refs/topics/archive/")).not.toBe("");
  });

  test("list only: the branch is listed, in the log pass and in the preview, and nothing is deleted", async () => {
    const gc = runner({ settings: () => ({ abandonDays: 7, gcForeign: "off", maxPerProject: 50, listOnly: true }) });
    expect((await gc.runWorktreeGc())!.leftoverBranches).toEqual([pr.branch]);
    const plan = (await gc.planWorktreeGc({ weigh: true }))!;
    expect(toPlanPayload(plan, () => "proj").entries.filter((e) => e.cls === "branch").map((e) => e.absPath)).toEqual([`${fx.repo}/${pr.branch}`]);
    expect(fx.branchExists(pr.branch)).toBe(true);
    expect(fx.git("for-each-ref", "refs/topics/")).toBe("");
  });

  test("saved, the default mode: a branch always stays, and the pass deletes and reports none", async () => {
    const got = await sweep({ settings: () => ({ abandonDays: 7, gcForeign: "off", maxPerProject: 50, savedOnly: true }) });
    expect(got.leftoverBranches).toBeUndefined();
    expect(fx.branchExists(pr.branch)).toBe(true);
    expect(fx.git("for-each-ref", "refs/topics/")).toBe("");
  });

  test("a commit added after the merge keeps the branch", async () => {
    fx.commitOn(pr.branch, "late.txt", "late\n");
    expect((await sweep()).leftoverBranches).toEqual([]);
    expect(fx.branchExists(pr.branch)).toBe(true);
  });

  test("the branch took main again after the merge and has nothing of its own: it goes", async () => {
    for (let i = 0; i < 3; i++) writeFileSync(join(fx.repo, `main-${i}.txt`), "main\n");
    fx.git("add", "-A");
    fx.git("commit", "-qm", "main moved on again");
    fx.git("checkout", "-q", pr.branch);
    fx.git("merge", "-q", "-X", "theirs", "-m", "take main", "main");
    fx.git("checkout", "-q", "main");
    expect((await sweep()).leftoverBranches).toEqual([pr.branch]);
  });

  test("the branch took main again and then committed: kept", async () => {
    fx.git("checkout", "-q", pr.branch);
    fx.git("merge", "-q", "-X", "theirs", "-m", "take main", "main");
    fx.git("checkout", "-q", "main");
    fx.commitOn(pr.branch, "late.txt", "late\n");
    expect((await sweep()).leftoverBranches).toEqual([]);
    expect(fx.branchExists(pr.branch)).toBe(true);
  });

  for (const took of ["never", "before the revert", "after the revert"] as const) {
    test(`main reverted the merge, the branch took main ${took}: kept, and the card says which files`, async () => {
      const takeMain = () => {
        fx.git("checkout", "-q", pr.branch);
        fx.git("merge", "-q", "-X", "theirs", "-m", "take main", "main");
        fx.git("checkout", "-q", "main");
      };
      if (took === "before the revert") takeMain();
      fx.git("revert", "--no-commit", "-X", "theirs", pr.mergeCommit);
      fx.git("commit", "-qm", "revert");
      if (took === "after the revert") takeMain();
      db.run("INSERT INTO tasks (id, project_id, text, status, delivery_branch, created_at, updated_at) VALUES ('t1', 'proj-1', 'card', 'done', ?, '2026-12-01', '2026-12-01')", [pr.branch]);
      expect((await sweep()).leftoverBranches).toEqual([]);
      expect(fx.branchExists(pr.branch)).toBe(true);
      const notes = (db.prepare("SELECT content FROM task_comments").all() as Array<{ content: string }>).map((c) => c.content).join("\n");
      expect(notes).toMatch(/main non (contiene più|ha) le sue modifiche/);
      expect(notes).toContain("`b.txt`");
    });
  }

  test("GitHub does not answer: nothing goes", async () => {
    const got = await sweep({ mergedPrIndex: async () => ({ ok: false, error: "mute" }) });
    expect(got.leftoverBranches).toEqual([]);
    expect(fx.branchExists(pr.branch)).toBe(true);
  });

  test("a branch another open card names is not looked at", async () => {
    db.run("INSERT INTO tasks (id, project_id, text, status, delivery_branch, created_at, updated_at) VALUES ('t2', 'proj-1', 'open', 'review', ?, '2026-12-01', '2026-12-01')", [pr.branch]);
    expect((await sweep()).leftoverBranches).toEqual([]);
    expect(fx.branchExists(pr.branch)).toBe(true);
  });

  test("a stash made on the branch survives it", async () => {
    fx.git("checkout", "-q", pr.branch);
    writeFileSync(join(fx.repo, "a.txt"), "stashed\n");
    fx.git("stash", "push", "-q");
    fx.git("checkout", "-q", "main");
    await sweep();
    expect(fx.git("stash", "show", "-p", "stash@{0}")).toContain("+stashed");
  });

  for (const [what, file, leave] of [
    ["an untracked file", "notes.txt", () => writeFileSync(join(wt, "notes.txt"), "mine\n")],
    ["an ignored .env", ".env", () => {
      writeFileSync(join(fx.repo, ".git", "info", "exclude"), ".env\n");
      writeFileSync(join(wt, ".env"), "TOKEN=1\n");
    }],
    ["a commit on a detached HEAD", "lone.txt", () => {
      inFolder("switch", "-q", "--detach");
      writeFileSync(join(wt, "lone.txt"), "lone\n");
      inFolder("add", "-A");
      inFolder("commit", "-qm", "lone");
    }],
    ["a stash", "a.txt", () => {
      writeFileSync(join(wt, "a.txt"), "stashed\n");
      inFolder("stash", "push", "-q");
    }],
  ] as const) {
    test(`the closed card's folder holds ${what}: still recoverable after two passes`, async () => {
      mount();
      db.run("INSERT INTO topics (id, worktree_id) VALUES ('tp-1', 'wt-1')");
      db.run("INSERT INTO tasks (id, project_id, text, status, delivery_branch, assigned_topic_id, created_at, updated_at) VALUES ('t1', 'proj-1', 'card', 'done', ?, 'tp-1', '2026-12-01', '2026-12-01')", [pr.branch]);
      leave();
      await sweep();
      await sweep();
      expect(kept(file)).toBe(true);
      if (what === "a stash") expect(fx.git("stash", "show", "-p", "stash@{0}")).toContain("+stashed");
    });
  }
});
