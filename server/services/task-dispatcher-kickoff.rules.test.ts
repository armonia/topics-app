/**
 * The kickoff is generic: the rules of one repository (its gates, scripts, protocol
 * doc) travel in the board setting `kickoffRules`, empty by default.
 *
 * @covers KANBAN-59
 */
import { describe, test, expect } from "bun:test";
import { createTaskService } from "./tasks";
import { freshDb, PID } from "./tasks-test-db";
import { TOPICS_APP_KICKOFF_RULES } from "../../shared/board";
import { createKickoff } from "./task-dispatcher-kickoff";
import type { DispatcherCtx } from "./task-dispatcher-context";

function kickoff(rules?: string) {
  const db = freshDb();
  db.run(
    "INSERT INTO tasks (id, project_id, text, description, status, created_at, updated_at) VALUES ('t1', ?, 'Card title', 'Card description', 'todo', 'x', 'x')",
    [PID],
  );
  const svc = createTaskService(db);
  if (rules !== undefined) svc.updateBoardSettings(PID, { kickoffRules: rules });
  const k = createKickoff({ core: { deps: { svc } } } as unknown as DispatcherCtx);
  return k.buildKickoff(svc.get("t1")!.task);
}

describe("kickoffRules", () => {
  test("a board without kickoffRules carries nothing specific to the Topics repository", () => {
    const text = kickoff();
    for (const s of ["board-protocol", "check:", "gates:deliver", "bun run bump", "no-personal-data", "knip.jsonc"]) {
      expect(text).not.toContain(s);
    }
  });

  test("the Topics repository board still carries its own rules", () => {
    const text = kickoff(TOPICS_APP_KICKOFF_RULES);
    for (const s of ["board-protocol", "check:deadcode", "bun run gates:deliver", "bun run bump", "THE REPO IS PUBLIC"]) {
      expect(text).toContain(s);
    }
  });

  test("the setting round-trips and an empty value clears it", () => {
    const svc = createTaskService(freshDb());
    expect(svc.getBoardSettings(PID).kickoffRules).toBe("");
    svc.updateBoardSettings(PID, { kickoffRules: " keep it short " });
    expect(svc.getBoardSettings(PID).kickoffRules).toBe("keep it short");
    svc.updateBoardSettings(PID, { kickoffRules: "" });
    expect(svc.getBoardSettings(PID).kickoffRules).toBe("");
  });
});

describe("kickoffRules seed migration", () => {
  test("seeds the topics-app board with TOPICS_APP_KICKOFF_RULES, and leaves other boards empty", async () => {
    const { mkdtempSync, readFileSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { initDatabase, closeDatabase } = await import("../db");
    const dir = mkdtempSync(join(tmpdir(), "kickoff-rules-"));
    try {
      const db = initDatabase(dir);
      const now = "2026-01-01T00:00:00Z";
      for (const [id, slug] of [["p-app", "topics-app"], ["p-other", "other"]]) {
        db.run("INSERT INTO projects (id, name, slug, path, created_at, updated_at) VALUES (?, ?, ?, '/x', ?, ?)", [id, slug, slug, now, now]);
      }
      const sql = readFileSync(join(import.meta.dir, "../db/migrations/20261221180945-board-kickoff-rules.sql"), "utf8");
      db.exec(sql.slice(sql.indexOf("INSERT OR IGNORE")));
      const row = (id: string) => db.query("SELECT kickoff_rules AS r FROM board_settings WHERE project_id = ?").get(id) as { r: string | null } | null;
      expect(row("p-app")?.r).toBe(TOPICS_APP_KICKOFF_RULES);
      expect(row("p-other")).toBeNull();
    } finally {
      closeDatabase();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
