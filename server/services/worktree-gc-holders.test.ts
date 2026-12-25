/**
 * WHO HOLDS A FOLDER, on real git and with real processes: any process working in
 * it, a chat that is not archived, or a process list nobody could read in full.
 *
 * @covers WORKTREE-09
 */
import { fakeTrash } from "../../tests/helpers/fake-trash";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createWorktreeGcRunner, type WorktreeGcDeps } from "./worktree-gc-runner";
import { gitEnv } from "../../tests/setup/bun-test-preload";

type Row = { id: string; projectId: string; absPath: string; branchName: string; mode: "branch"; status: "ready"; createdAt: string };

function git(cwd: string, ...args: string[]): number {
  return Bun.spawnSync(["git", "-C", cwd, ...args], { stdout: "ignore", stderr: "ignore", env: gitEnv() }).exitCode;
}

describe("a finished checkout somebody still holds", () => {
  let root: string;
  let repo: string;
  let db: Database;
  let rows: Map<string, Row>;
  let children: Array<{ kill(): void; exited: Promise<number> }>;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "gc-holders-"));
    repo = join(root, "repo");
    rows = new Map();
    children = [];
    db = new Database(":memory:");
    db.run("CREATE TABLE topics (id TEXT PRIMARY KEY, session_key TEXT, worktree_id TEXT, project_path TEXT, archived INTEGER NOT NULL DEFAULT 0)");
    db.run("CREATE TABLE tasks (id TEXT PRIMARY KEY, status TEXT, archived INTEGER, assigned_topic_id TEXT)");
    mkdirSync(repo);
    expect(git(repo, "init", "-q", "-b", "main")).toBe(0);
    git(repo, "config", "user.email", "t@t.t");
    git(repo, "config", "user.name", "t");
    writeFileSync(join(repo, "base.txt"), "base\n");
    git(repo, "add", "-A");
    expect(git(repo, "commit", "-q", "-m", "base")).toBe(0);
  });
  afterEach(async () => {
    for (const c of children) { c.kill(); await c.exited; }
    db.close();
    rmSync(root, { recursive: true, force: true });
  });

  /** A clean checkout level with main and with no card: the shape every pass reaps. */
  function mount(name: string, absPath = join(root, "wt", name)): Row {
    expect(git(repo, "worktree", "add", "-q", "-b", `topics/${name}`, absPath, "main")).toBe(0);
    mkdirSync(join(absPath, "sub"));
    const row: Row = { id: `wt-${name}`, projectId: "p", absPath, branchName: `topics/${name}`, mode: "branch", status: "ready", createdAt: "2026-12-01T00:00:00Z" };
    rows.set(row.id, row);
    return row;
  }

  function runner(over: Partial<WorktreeGcDeps> = {}) {
    return createWorktreeGcRunner({
      db,
      worktreeStore: { list: () => [...rows.values()] },
      trash: fakeTrash,
      worktreeManager: {
        delete: async (id) => {
          const row = rows.get(id);
          return !!row && git(repo, "worktree", "remove", "--force", row.absPath) === 0 && rows.delete(id);
        },
      },
      projectStore: { get: () => ({ path: repo }) },
      getTopicBySessionKey: () => null,
      resolveTopicCwd: () => null,
      svc: { get: () => null, release: () => undefined, addComment: () => undefined },
      broadcast: () => {},
      isInFlight: () => false,
      worktreeOfTask: () => null,
      deliveryIsOnMain: async () => null,
      previewList: () => [],
      previewTeardown: async () => {},
      settings: () => ({ abandonDays: 7, gcForeign: "off", maxPerProject: 50 }),
      ...over,
    });
  }

  async function plannedReason(r: ReturnType<typeof runner>, row: Row): Promise<string> {
    const planned = (await r.planWorktreeGc())!.entries.find((e) => e.rowId === row.id)?.planned;
    return planned?.action === "keep" ? planned.reason : `NOT KEPT: ${planned?.action}`;
  }

  function workIn(cwd: string): void {
    children.push(Bun.spawn(["sleep", "60"], { cwd, stdout: "ignore", stderr: "ignore" }));
  }

  // Windows cannot say where a process works: there every folder stays (case c).
  test.skipIf(process.platform === "win32")("(a) any process working in it, or below it, keeps it; once it ends the folder goes", async () => {
    const top = mount("top");
    const below = mount("è-below");
    // The row spells the folder through a link; the system names the real one.
    symlinkSync(join(root, "wt"), join(root, "link"));
    below.absPath = join(root, "link", "è-below");
    const free = mount("free");
    workIn(top.absPath);
    workIn(join(below.absPath, "sub"));
    const r = runner();
    expect(await plannedReason(r, top)).toBe("processo nella cartella: sleep");
    expect(await plannedReason(r, below)).toBe("processo nella cartella: sleep");
    await r.runWorktreeGc();
    expect([top, below, free].map((w) => existsSync(w.absPath))).toEqual([true, true, false]);
    for (const c of children) { c.kill(); await c.exited; }
    await r.runWorktreeGc();
    expect([top, below].map((w) => existsSync(w.absPath))).toEqual([false, false]);
  }, 30_000);

  test("(a) a process that walks in after the pass began is seen right before the removal", async () => {
    const row = mount("late");
    let reads = 0;
    const r = runner({ readProcesses: async () => (++reads === 1 ? [] : [{ command: "bun", cwd: row.absPath }]) });
    const summary = await r.runWorktreeGc();
    expect(existsSync(row.absPath)).toBe(true);
    expect(summary!.keptReasons).toEqual({ "processo nella cartella: bun": 1 });
  });

  test("one read serves the whole pass: only a folder about to go asks again", async () => {
    for (const n of ["one", "two", "three"]) mount(n);
    const held = [...rows.values()].map((w) => ({ command: "bun", cwd: w.absPath }));
    let reads = 0;
    await runner({ readProcesses: async () => { reads++; return held; } }).runWorktreeGc();
    expect([rows.size, reads]).toEqual([3, 1]);
  });

  test("(b) a chat that is not archived keeps it, bound to the row or working inside; archived, it goes", async () => {
    const bound = mount("bound");
    const inside = mount("inside");
    db.run("INSERT INTO topics (id, worktree_id) VALUES ('t1', ?)", [bound.id]);
    db.run("INSERT INTO topics (id, project_path) VALUES ('t2', ?)", [join(inside.absPath, "sub")]);
    const r = runner({ readProcesses: async () => [] });
    for (const row of [bound, inside]) expect(await plannedReason(r, row)).toBe("chat non archiviata sulla cartella");
    await r.runWorktreeGc();
    expect([bound, inside].map((w) => existsSync(w.absPath))).toEqual([true, true]);
    db.run("UPDATE topics SET archived = 1");
    await r.runWorktreeGc();
    expect([bound, inside].map((w) => existsSync(w.absPath))).toEqual([false, false]);
  }, 30_000);

  test("(c) a process list that failed keeps it, at the start of the pass and right before the removal", async () => {
    const row = mount("unread");
    const blind = runner({ readProcesses: async () => ({ unread: "sleep: EACCES" }) });
    expect(await plannedReason(blind, row)).toBe("processi non leggibili (sleep: EACCES): nel dubbio resta");
    await blind.runWorktreeGc();
    expect(existsSync(row.absPath)).toBe(true);
    let reads = 0;
    await runner({ readProcesses: async () => { if (++reads > 1) throw new Error("EIO"); return []; } }).runWorktreeGc();
    expect(existsSync(row.absPath)).toBe(true);
    const broken = runner({ readProcesses: async () => [] });
    db.run("DROP TABLE topics");
    db.run("CREATE TABLE topics (id TEXT PRIMARY KEY, session_key TEXT, worktree_id TEXT)");
    expect(await plannedReason(broken, row)).toBe("chat non leggibili: nel dubbio resta");
  }, 30_000);

  test("a file hidden from git (skip-worktree, assume-unchanged) keeps it", async () => {
    for (const flag of ["--skip-worktree", "--assume-unchanged"]) {
      const row = mount(flag.slice(2));
      expect(git(row.absPath, "update-index", flag, "base.txt")).toBe(0);
      writeFileSync(join(row.absPath, "base.txt"), "changed, and git status says nothing\n");
      const r = runner({ readProcesses: async () => [] });
      expect(await plannedReason(r, row)).toBe("file nascosto a git: base.txt");
      await r.runWorktreeGc();
      expect(existsSync(row.absPath)).toBe(true);
    }
  }, 30_000);
});
