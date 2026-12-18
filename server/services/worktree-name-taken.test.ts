/**
 * A generated worktree name skips branches a finished card or the repo already owns.
 *
 * @covers WORKTREE-02
 */
import { test, expect } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { freeWorktreeName, makeNameTaken } from "./worktree-name-taken";
import { generateWorktreeName } from "../utils/worktree-naming";
import { freshDb } from "./tasks-test-db";
import { gitEnv } from "../../tests/setup/bun-test-preload";

test("name of a finished card's branch or an existing local branch is taken", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wnt-"));
  try {
    const g = (...a: string[]) => spawnSync("git", ["-C", dir, ...a], { env: gitEnv() });
    spawnSync("git", ["init", "-q", dir], { env: gitEnv() });
    g("-c", "user.email=t@t", "-c", "user.name=t", "-c", "commit.gpgsign=false", "commit", "-q", "--allow-empty", "-m", "x");
    g("branch", "topics/local-one");
    const db = freshDb();
    db.prepare("INSERT INTO tasks (id, project_id, text, status, created_at, updated_at, delivery_branch) VALUES ('c1','p','t','done','2026-11-22','2026-11-22','topics/harmonic-hammer')").run();
    const taken = await makeNameTaken(db as never, dir);
    expect(taken("harmonic-hammer")).toBe(true);
    expect(taken("local-one")).toBe(true);
    expect(taken("free-name")).toBe(false);
    // the project's own worktree names stay taken too
    expect(await freeWorktreeName(db as never, dir, { has: () => true })).toMatch(/-[0-9a-f]{4}$/);
    // every plain pair is "taken": the generator must fall back to the hex suffix
    expect(generateWorktreeName({ has: (x) => /^[a-z]+-[a-z]+$/.test(x) })).toMatch(/^[a-z]+-[a-z]+-[0-9a-f]{4}$/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
