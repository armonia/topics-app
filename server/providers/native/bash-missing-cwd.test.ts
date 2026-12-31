/**
 * The native `bash` with a working directory that no longer exists.
 *
 * 18/12, coordinator topic: every `bash` failed with
 * "ENOENT: no such file or directory, posix_spawn '/usr/sbin/taskpolicy'"
 * while taskpolicy was there. Bun names argv[0] when the CWD is missing, and
 * the cwd was the session's workspace, kept from the session's first turn: a
 * topic worktree removed since. Two guards:
 *   · the tool names the missing folder, not the binary in front of it;
 *   · the session reads its folder again at every turn, so the next turn runs
 *     where the topic now points (the project) instead of the dead worktree.
 *
 * @covers MP-NATCWD-01
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { executeTool } from "./tools";
import { initDatabase, closeDatabase, getDatabase } from "../../../scripts/lib/db/db";
import { NativeProvider } from "./provider";

const base = realpathSync(mkdtempSync(join(tmpdir(), "bash-missing-cwd-")));
// Best effort: on Windows the folder can still be held a moment after the DB closes.
afterAll(() => { try { rmSync(base, { recursive: true, force: true }); } catch { /* best effort */ } });

describe("native bash: a working directory that is gone", () => {
  test("names the missing folder, not the binary that spawns", async () => {
    const gone = join(base, "removed-worktree");
    mkdirSync(gone);
    rmSync(gone, { recursive: true });
    const r = await executeTool("bash", { command: "echo should-not-run" }, { workspace: gone });
    expect(r.isError).toBe(true);
    expect(r.content).toContain(gone);
    expect(r.content).not.toContain("should-not-run");
    expect(r.content).not.toContain("posix_spawn");
  });

  test("an explicit cwd that is gone is named too", async () => {
    const ws = join(base, "ws");
    mkdirSync(ws);
    const r = await executeTool("bash", { command: "echo hi", cwd: "server" }, { workspace: ws });
    expect(r.isError).toBe(true);
    expect(r.content).toContain(join(ws, "server"));
  });

  test("an existing workspace still runs", async () => {
    const ws = join(base, "ok");
    mkdirSync(ws);
    const r = await executeTool("bash", { command: "pwd" }, { workspace: ws });
    expect(r.isError).toBeFalsy();
    expect(r.content).toContain(ws);
  });
});

describe("native session: its folder follows the topic", () => {
  let project: string;
  let worktree: string;

  beforeAll(() => {
    const root = join(base, "db");
    const migDir = join(root, "runtime", "db", "migrations");
    mkdirSync(migDir, { recursive: true });
    const real = join(import.meta.dir, "..", "..", "db", "migrations");
    for (const f of readdirSync(real)) if (f.endsWith(".sql")) writeFileSync(join(migDir, f), readFileSync(join(real, f), "utf-8"));
    initDatabase(root);
    project = join(base, "project");
    worktree = join(base, "worktrees", "card-wt");
    mkdirSync(project, { recursive: true });
    mkdirSync(worktree, { recursive: true });
    const now = new Date().toISOString();
    const db = getDatabase();
    db.prepare(`INSERT INTO projects (id, name, slug, path, archived, created_at, updated_at) VALUES ('p', 'P', 'p', ?, 0, ?, ?)`).run(project, now, now);
    db.prepare(`INSERT INTO worktrees (id, project_id, name, mode, abs_path, status, created_at, updated_at) VALUES ('wt', 'p', 'wt', 'branch', ?, 'ready', ?, ?)`).run(worktree, now, now);
    db.prepare(`INSERT INTO topics (id, name, slug, session_key, project_path, worktree_id, created_at, updated_at) VALUES ('t', 'T', 't', 'topic:t', ?, 'wt', ?, ?)`).run(project, now, now);
  });
  afterAll(() => { try { closeDatabase(); } catch { /* closed */ } });

  test("a worktree removed while the session lives is not its cwd at the next turn", () => {
    const p = new NativeProvider({ type: "native", model: "claude-haiku-4-5-20251001" });
    const sessionFor = (k: string) => (p as unknown as { sessionFor(k: string): { workspace: string | null } }).sessionFor(k);
    expect(sessionFor("topic:t").workspace).toBe(worktree);
    rmSync(worktree, { recursive: true });
    expect(sessionFor("topic:t").workspace).toBe(project);
    p.stop?.();
  });
});
