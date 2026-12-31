/**
 * Coordination work split by project (card 4f7fd471): the register of card
 * actions that tells the hub which project a coordination turn worked for,
 * and the weekly brake that stops only the work on a capped project, never
 * the coordinator on the others.
 *
 * @covers USAGE-33
 */
import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { TASKS_DDL, TASKS_FK_STUBS_DDL } from "../db/test-schema";
import { automation, turnGate } from "../services/turn-gate";
import { configureHubProjectBudget, parseHubBudgets, setHubBudgetSnapshotForTests } from "./hub-project-budget";
import { backfillCardActions, classifyCardRequest, readCardActions, recordCardRequest } from "./card-actions";

const AGENT_HOME = "/Users/a/.topics/agents/assistant";
const QUADRA = "/Users/a/Projects/quadra";
const SITE_DIR = "/Users/a/Projects/zenocms";
const QUADRA_TASK = "9a1b2c3d-1111-4222-a333-444455556666";
const SITE_TASK = "7f6e5d4c-1111-4222-a333-444455556666";

function db(): Database {
  const d = new Database(":memory:");
  d.run(TASKS_DDL);
  d.run("CREATE TABLE topics (id TEXT PRIMARY KEY, session_key TEXT, project_path TEXT, archived INTEGER NOT NULL DEFAULT 0)");
  d.run(TASKS_FK_STUBS_DDL);
  d.run("CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT, path TEXT, archived INTEGER NOT NULL DEFAULT 0)");
  d.run("CREATE TABLE subagents (id TEXT PRIMARY KEY, parent_session_key TEXT, cwd TEXT, session_key TEXT)");
  d.run("CREATE TABLE task_comments (id TEXT PRIMARY KEY, task_id TEXT, author TEXT, content TEXT, created_at TEXT)");
  d.run(readFileSync(join(import.meta.dir, "../../runtime/db/migrations/20261206211712-hub-budget-overrides.sql"), "utf8"));
  d.exec(readFileSync(join(import.meta.dir, "../../runtime/db/migrations/20261209040303-budget-pass-expiry.sql"), "utf8"));
  d.run("INSERT INTO projects (id, name, path) VALUES ('quadra-x1', 'quadra', ?), ('zeno-x2', 'zenocms', ?)", [QUADRA, SITE_DIR]);
  const now = new Date().toISOString();
  for (const [id, p] of [[QUADRA_TASK, "quadra-x1"], [SITE_TASK, "zeno-x2"]]) {
    d.run("INSERT INTO tasks (id, project_id, text, status, created_at, updated_at) VALUES (?, ?, 'x', 'todo', ?, ?)", [id, p, now, now]);
  }
  return d;
}

describe("the register of card actions (single source for the hub)", () => {
  test("a write and a single-card read are stored with the card's project, by full id or 8-char prefix", () => {
    const d = db();
    expect(recordCardRequest(d, "POST", `/api/boards/quadra-x1/tasks/${QUADRA_TASK}/comments`, 201, 1000)).toBe(true);
    expect(recordCardRequest(d, "GET", `/api/all-boards/tasks/${SITE_TASK.slice(0, 8)}`, 200, 2000)).toBe(true);
    expect(readCardActions(d, 0)).toEqual([
      { at: 1000, taskId: QUADRA_TASK, projectId: "quadra-x1", projectPath: QUADRA, kind: "write" },
      { at: 2000, taskId: SITE_TASK, projectId: "zeno-x2", projectPath: SITE_DIR, kind: "read_one" },
    ]);
  });

  test("wide reads (the whole board, a board's list) are not acting on a card and leave no trace", () => {
    const d = db();
    expect(classifyCardRequest("GET", "/api/all-boards/tasks")?.kind).toBe("read_wide");
    expect(classifyCardRequest("GET", "/api/boards/quadra-x1/tasks")?.kind).toBe("read_wide");
    expect(classifyCardRequest("GET", "/api/all-boards/tasks/by-topic/abc")?.kind).toBe("read_wide");
    expect(recordCardRequest(d, "GET", "/api/all-boards/tasks", 200)).toBe(false);
    expect(recordCardRequest(d, "GET", "/api/boards/quadra-x1/tasks", 200)).toBe(false);
    expect(readCardActions(d, 0)).toEqual([]);
  });

  test("a failed request is not an action", () => {
    expect(recordCardRequest(db(), "PATCH", `/api/boards/quadra-x1/tasks/${QUADRA_TASK}`, 404)).toBe(false);
  });

  test("backfill reads the server log lines and the comments, once", () => {
    const d = db();
    d.run("INSERT INTO task_comments (id, task_id, author, content, created_at) VALUES ('c1', ?, 'agent', 'ok', '2026-12-03T10:00:00.250Z')", [SITE_TASK]);
    const log = [
      `2026-12-06T00:29:37.388Z [HTTP] ✓ PATCH /api/boards/quadra-x1/tasks/${QUADRA_TASK} 200 4ms`,
      "2026-12-06T00:29:37.390Z [HTTP] ✓ GET /api/all-boards/tasks 200 4ms",
    ];
    const since = Date.parse("2026-12-02T00:00:00Z");
    expect(backfillCardActions(d, { logLines: log, sinceMs: since })).toBe(2);
    expect(backfillCardActions(d, { logLines: log, sinceMs: since })).toBe(0);
    expect(readCardActions(d, since).map((a) => [a.at, a.projectId])).toEqual([
      [Date.parse("2026-12-03T10:00:00.250Z"), "zeno-x2"],
      [Date.parse("2026-12-06T00:29:37.388Z"), "quadra-x1"],
    ]);
  });
});

describe("the weekly brake does not stop the coordinator", () => {
  afterEach(() => configureHubProjectBudget(null));
  const SPAWN = automation("agent-spawn");
  const capped = () => setHubBudgetSnapshotForTests(parseHubBudgets(
    { projects: { quadra: { match: ["quadra"], budgetPct: 5 }, zenocms: { match: ["zenocms"], budgetPct: 20 }, jarvis: { match: ["-topics-agents-assistant"], budgetPct: 5 } } },
    { projects: [{ name: "quadra", claude: 9 }, { name: "zenocms", claude: 2 }, { name: "jarvis", claude: 30 }] },
  ));

  test("a master in the agent home spawns work for zenocms while its own folder's project is past the cap", () => {
    const d = db();
    capped();
    d.run("INSERT INTO topics (id, session_key, project_path) VALUES ('m', 'topic:master00', ?)", [AGENT_HOME]);
    const g = turnGate(d, SPAWN, null, Date.now(), { folder: AGENT_HOME, sessionKey: "topic:master00", targetFolder: SITE_DIR });
    expect(g.allowed).toBe(true);
  });

  test("the same master is stopped on quadra, the project past its cap", () => {
    const d = db();
    capped();
    d.run("INSERT INTO topics (id, session_key, project_path) VALUES ('m', 'topic:master00', ?)", [AGENT_HOME]);
    const g = turnGate(d, SPAWN, null, Date.now(), { folder: AGENT_HOME, sessionKey: "topic:master00", targetFolder: QUADRA });
    expect(g.allowed).toBe(false);
    expect(g.message).toContain("quadra");
  });

  test("a project's own chat cannot dodge its cap by aiming a child elsewhere", () => {
    const d = db();
    capped();
    d.run("INSERT INTO topics (id, session_key, project_path) VALUES ('q', 'topic:quadra00', ?)", [QUADRA]);
    expect(turnGate(d, SPAWN, null, Date.now(), { folder: QUADRA, sessionKey: "topic:quadra00", targetFolder: SITE_DIR }).allowed).toBe(false);
  });

  test("a folder the installation names as a coordinator spends the target's week, nothing named means its own", () => {
    const d = db();
    const COORDINATOR_DIR = "/srv/assistant-repo";
    setHubBudgetSnapshotForTests(parseHubBudgets(
      { projects: { quadra: { match: ["quadra"], budgetPct: 5 }, zenocms: { match: ["zenocms"], budgetPct: 20 }, coord: { match: ["assistant-repo"], budgetPct: 5 } } },
      { projects: [{ name: "quadra", claude: 9 }, { name: "zenocms", claude: 2 }, { name: "coord", claude: 30 }] },
    ));
    const before = process.env.TOPICS_COORDINATOR_FOLDERS;
    try {
      delete process.env.TOPICS_COORDINATOR_FOLDERS;
      expect(turnGate(d, SPAWN, null, Date.now(), { folder: COORDINATOR_DIR, targetFolder: SITE_DIR }).allowed).toBe(false);
      process.env.TOPICS_COORDINATOR_FOLDERS = `${COORDINATOR_DIR}/`;
      expect(turnGate(d, SPAWN, null, Date.now(), { folder: COORDINATOR_DIR, targetFolder: SITE_DIR }).allowed).toBe(true);
      expect(turnGate(d, SPAWN, null, Date.now(), { folder: `${COORDINATOR_DIR}/sub`, targetFolder: QUADRA }).allowed).toBe(false);
    } finally {
      if (before === undefined) delete process.env.TOPICS_COORDINATOR_FOLDERS; else process.env.TOPICS_COORDINATOR_FOLDERS = before;
    }
  });

  test("light coordination (comments, status) never meets the weekly brake", () => {
    const d = db();
    capped();
    for (const source of ["agent-chat", "card-outcome-wake", "hook-nudge"] as const) {
      expect(turnGate(d, automation(source), null, Date.now(), { folder: QUADRA, sessionKey: "topic:quadra00" }).allowed).toBe(true);
    }
  });
});
