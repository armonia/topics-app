/**
 * The hub's weekly brake, the four bars of card 97539916: a card's turn spends
 * its board's week wherever it runs, a project with no budget gets the default
 * cap, the refusal proposes three answers, and a raise lasts until the end of
 * the week only.
 *
 * @covers USAGE-33
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { TASKS_DDL, TASKS_FK_STUBS_DDL } from "../db/test-schema";
import { automation, turnGate } from "../services/turn-gate";
import { allowOnce, configureHubProjectBudget, PASS_TTL_MS, parseHubBudgets, raiseUntil, setHubBudgetSnapshotForTests } from "./hub-project-budget";
import { budgetFolderForSession } from "./budget-attribution";
import { weeklyBudgetRows, weeklyBudgetsRoute } from "../routes/weekly-budgets";

const AGENT_HOME = "/Users/a/.topics/agents/assistant";
const BOARD_DIR = "/Users/a/Projects/zenocms";
const TOPIC_ID = "1d9be642-1111-4222-a333-444455556666";
const SESSION = `topic:${TOPIC_ID.slice(0, 8)}`;
const SPAWN = automation("agent-spawn");

function db(): Database {
  const d = new Database(":memory:");
  d.run(TASKS_DDL);
  d.run("CREATE TABLE topics (id TEXT PRIMARY KEY, session_key TEXT, project_path TEXT, archived INTEGER NOT NULL DEFAULT 0)");
  d.run(TASKS_FK_STUBS_DDL);
  d.run("CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT, path TEXT, archived INTEGER NOT NULL DEFAULT 0)");
  d.run("CREATE TABLE subagents (id TEXT PRIMARY KEY, parent_session_key TEXT, cwd TEXT, session_key TEXT)");
  d.run(readFileSync(join(import.meta.dir, "../../runtime/db/migrations/20261206211712-hub-budget-overrides.sql"), "utf8"));
  d.exec(readFileSync(join(import.meta.dir, "../../runtime/db/migrations/20261209040303-budget-pass-expiry.sql"), "utf8"));
  d.run("INSERT INTO projects (id, name, path) VALUES ('p-zeno', 'zenocms', ?), ('p-jarvis', 'jarvis', ?)", [BOARD_DIR, AGENT_HOME]);
  return d;
}

/** A card of the zenocms board whose agent runs in Jarvis's home. */
function cardInAgentHome(d: Database): void {
  d.run("INSERT INTO topics (id, session_key, project_path) VALUES (?, ?, ?)", [TOPIC_ID, SESSION, AGENT_HOME]);
  const now = new Date().toISOString();
  d.run(
    "INSERT INTO tasks (id, project_id, text, status, created_at, updated_at, assigned_topic_id) VALUES ('t1', 'p-zeno', 'x', 'in_progress', ?, ?, ?)",
    [now, now, TOPIC_ID],
  );
}

const hub = (settings: Record<string, unknown>, live: { name: string; claude: number; priority?: string }[]) =>
  setHubBudgetSnapshotForTests(parseHubBudgets({ projects: settings }, { projects: live }));

afterEach(() => configureHubProjectBudget(null));

describe("(a) attribution: a card's turn spends its board's week", () => {
  let d: Database;
  beforeEach(() => { d = db(); cardInAgentHome(d); });

  test("a zenocms card running in Jarvis's folder counts on zenocms", () => {
    expect(budgetFolderForSession(d, SESSION, AGENT_HOME)).toBe(BOARD_DIR);
    hub({ zenocms: { match: ["zenocms"], budgetPct: 5 }, jarvis: { match: ["-topics-agents-assistant"], budgetPct: 50 } },
      [{ name: "zenocms", claude: 7 }, { name: "jarvis", claude: 1 }]);
    const g = turnGate(d, SPAWN, null, Date.now(), { folder: AGENT_HOME, sessionKey: SESSION });
    expect(g.allowed).toBe(false);
    expect(g.message).toContain("zenocms");
  });

  test("a child asked to work in a folder spends that folder, through a parent in the agent home", () => {
    d.run("INSERT INTO topics (id, session_key, project_path) VALUES ('chat', 'topic:chat0000', ?)", [AGENT_HOME]);
    d.run("INSERT INTO subagents (id, parent_session_key, cwd, session_key) VALUES ('s1', 'topic:chat0000', ?, 'topic:child001')", ["/Users/a/Projects/quadra"]);
    d.run("INSERT INTO subagents (id, parent_session_key, cwd, session_key) VALUES ('s2', 'topic:child001', ?, 'topic:child002')", [AGENT_HOME]);
    expect(budgetFolderForSession(d, "topic:child002", AGENT_HOME)).toBe("/Users/a/Projects/quadra");
    expect(budgetFolderForSession(d, "topic:chat0000", AGENT_HOME)).toBe(AGENT_HOME);
  });
});

describe("(b) default cap", () => {
  test("a project with no budgetPct gets the default and the brake fires there", () => {
    const d = db();
    hub({ zenocms: { match: ["zenocms"], priority: "alta" }, pop: { match: ["pop"], priority: "bassa" } },
      [{ name: "zenocms", claude: 10.5 }, { name: "pop", claude: 3 }]);
    const g = turnGate(d, SPAWN, null, Date.now(), { folder: BOARD_DIR });
    expect(g.allowed).toBe(false);
    expect(g.message).toContain("budget 10%");
    expect(turnGate(d, SPAWN, null, Date.now(), { folder: "/Users/a/Projects/pop" }).message).toContain("budget 3%");
    expect(weeklyBudgetRows(d).find((r) => r.projectId === "p-zeno")).toMatchObject({ capPct: 10, capSource: "default", usedPct: 10.5, over: true });
  });
});

describe("(c) the refusal proposes, continue passes one turn only", () => {
  test("three answers in the text; continue lets that turn through and not the next", () => {
    const d = db();
    hub({ zenocms: { match: ["zenocms"], budgetPct: 5 } }, [{ name: "zenocms", claude: 6 }]);
    const g = turnGate(d, SPAWN, null, Date.now(), { folder: BOARD_DIR });
    expect(g.allowed).toBe(false);
    expect(g.message).toContain("Prosegui stavolta");
    expect(g.message).toContain("Alza il tetto a 15% fino a fine settimana");
    expect(g.message).toContain("Lascia fermo");
    allowOnce(d, "zenocms");
    expect(turnGate(d, SPAWN, null, Date.now(), { folder: BOARD_DIR }).allowed).toBe(true);
    expect(turnGate(d, SPAWN, null, Date.now(), { folder: BOARD_DIR }).allowed).toBe(false);
  });
});

describe("(c) the refusal is for a person, and its pass does not linger", () => {
  test("the refusal carries no endpoint an agent could call to lift its own brake, and states what stops", () => {
    const d = db();
    hub({ zenocms: { match: ["zenocms"], budgetPct: 5 } }, [{ name: "zenocms", claude: 6 }]);
    const g = turnGate(d, SPAWN, null, Date.now(), { folder: BOARD_DIR });
    expect(g.message).not.toContain("/api/");
    expect(g.message).not.toContain("POST");
    expect(g.message).toContain("Si fermano solo i nuovi sottoagenti");
  });

  test("an unused pass expires, and repeated clicks never bank more than one turn", () => {
    const d = db();
    hub({ zenocms: { match: ["zenocms"], budgetPct: 5 } }, [{ name: "zenocms", claude: 6 }]);
    const now = Date.now();
    allowOnce(d, "zenocms", now - PASS_TTL_MS - 1);
    expect(turnGate(d, SPAWN, null, now, { folder: BOARD_DIR }).allowed).toBe(false);
    allowOnce(d, "zenocms", now);
    allowOnce(d, "zenocms", now);
    expect(turnGate(d, SPAWN, null, now + 1, { folder: BOARD_DIR }).allowed).toBe(true);
    expect(turnGate(d, SPAWN, null, now + 2, { folder: BOARD_DIR }).allowed).toBe(false);
  });
});

describe("the strip follows the card's project, not the folder the chat runs in", () => {
  test("GET /api/usage/weekly-budgets?session= names the project a card's session spends", async () => {
    const d = db();
    hub({ zenocms: { match: ["zenocms"], budgetPct: 5 } }, [{ name: "zenocms", claude: 6 }]);
    cardInAgentHome(d);
    const res = await weeklyBudgetsRoute(d, new Request(`http://x/api/usage/weekly-budgets?session=${SESSION}`), "GET", "/api/usage/weekly-budgets");
    const body = await res!.json() as { sessionPath?: string | null };
    expect(body.sessionPath).toBe(BOARD_DIR);
  });
});

describe("(d) raise until the end of the week", () => {
  test("turns pass while the raise holds, the old cap is back when it expires", () => {
    const d = db();
    hub({ zenocms: { match: ["zenocms"], budgetPct: 5 } }, [{ name: "zenocms", claude: 6 }]);
    const now = Date.now();
    raiseUntil(d, "zenocms", 15, now + 60_000);
    expect(turnGate(d, SPAWN, null, now, { folder: BOARD_DIR }).allowed).toBe(true);
    expect(weeklyBudgetRows(d, now).find((r) => r.projectId === "p-zeno")).toMatchObject({ capPct: 15, baseCapPct: 5, capSource: "raised" });
    const later = turnGate(d, SPAWN, null, now + 60_001, { folder: BOARD_DIR });
    expect(later.allowed).toBe(false);
    expect(later.message).toContain("budget 5%");
  });
});
