/**
 * The kickoff is generic: the rules of one repository (its gates, scripts, protocol
 * doc) travel in the board setting `kickoffRules`, empty by default.
 *
 * @covers KANBAN-59
 */
import { describe, test, expect } from "bun:test";
import { createTaskService } from "./tasks";
import { freshDb, PID } from "./tasks-test-db";
import { TOPICS_APP_KICKOFF_RULES, formatKickoffRules } from "../../shared/board";
import { createKickoff } from "./task-dispatcher-kickoff";
import type { DispatcherCtx } from "./task-dispatcher-context";
import { TOOL_HANDLERS, isToolAllowedForProfile } from "../mcp/topics-mcp-server";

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
  /** A brief that names a tool its reader does not have is an order nobody can follow. */
  test("every tool the brief names is one a card's agent has", () => {
    const text = kickoff(TOPICS_APP_KICKOFF_RULES);
    const named = Object.keys(TOOL_HANDLERS).filter((name) => new RegExp(`\\b${name}\\b`).test(text));
    expect(named).toContain("ask_open_question");
    expect(named.filter((name) => !isToolAllowedForProfile("dispatch", name))).toEqual([]);
  });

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
  test("seeds the board keyed by the project PATH (not projects.id), skips set values and other projects", async () => {
    const { mkdtempSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { initDatabase, closeDatabase } = await import("../../scripts/lib/db/db");
    const { seedTopicsAppKickoffRules } = await import("../../scripts/lib/db/migration-steps");
    const { projectIdForPath } = await import("../../shared/board");
    const dir = mkdtempSync(join(tmpdir(), "kickoff-rules-"));
    try {
      const db = initDatabase(dir);
      const now = "2026-01-01T00:00:00Z";
      for (const [id, slug, path] of [["p-app", "topics-app", "/work/topics-app"], ["p-other", "other", "/work/other"]]) {
        db.run("INSERT INTO projects (id, name, slug, path, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)", [id, slug, slug, path, now, now]);
      }
      const boardId = projectIdForPath("/work/topics-app");
      expect(boardId).not.toBe("p-app");
      db.run("INSERT INTO board_aliases (old_id, new_id, created_at) VALUES ('old-app', ?, 1)", [boardId]);
      db.run("INSERT INTO board_settings (project_id, kickoff_rules) VALUES ('old-app', 'mine')");
      db.run("UPDATE board_settings SET kickoff_rules = NULL WHERE project_id = ?", [boardId]);
      seedTopicsAppKickoffRules(db);
      const row = (id: string) => db.query("SELECT kickoff_rules AS r FROM board_settings WHERE project_id = ?").get(id) as { r: string | null } | null;
      expect(row(boardId)?.r).toBe(TOPICS_APP_KICKOFF_RULES);
      expect(row("old-app")?.r).toBe("mine");
      expect(row("p-app")).toBeNull();
      expect(row(projectIdForPath("/work/other"))).toBeNull();
    } finally {
      closeDatabase();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("formatKickoffRules", () => {
  test("drops blank lines and keeps indented continuations", () => {
    expect(formatKickoffRules("a\n\n  b\n- c")).toEqual(["- a", "  b", "- c"]);
  });
});
