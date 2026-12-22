/**
 * @covers MSEL-14
 *
 * Saved model choices follow the successor model, on a migrated synthetic DB.
 * No network: the live list, the CLI catalog, the Codex cache and the probe
 * are injected.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import type { Database } from "bun:sqlite";
import { closeDatabase, getDatabase, initDatabase } from "../db";
import { movedValue, planCodex, runModelFollow, splitPin, type CodexRow, type FollowDeps, type LiveRow } from "./model-follow";

const DAY = 24 * 60 * 60_000;
const NOW = Date.parse("2026-12-22T12:00:00Z");
const STAMP = "2026-01-01T00:00:00.000Z";

let tmpRoot = "";
let db: Database;

beforeAll(() => {
  tmpRoot = mkdtempSync(join(tmpdir(), "model-follow-"));
  const migDir = join(tmpRoot, "server", "db", "migrations");
  mkdirSync(migDir, { recursive: true });
  const real = join(import.meta.dir, "..", "db", "migrations");
  for (const f of readdirSync(real)) if (f.endsWith(".sql")) writeFileSync(join(migDir, f), readFileSync(join(real, f), "utf-8"));
  initDatabase(tmpRoot);
  db = getDatabase();
});

afterAll(() => {
  try { closeDatabase(); } catch { /* closed */ }
  rmSync(tmpRoot, { recursive: true, force: true });
});

const LIVE: LiveRow[] = [
  { id: "claude-opus-5-6", createdAt: new Date(NOW - 1 * DAY).toISOString() },
  { id: "claude-opus-5-5", createdAt: new Date(NOW - 70 * DAY).toISOString() },
  { id: "claude-opus-4-8", createdAt: new Date(NOW - 200 * DAY).toISOString() },
  { id: "claude-sonnet-5-6", createdAt: new Date(NOW - 1 * DAY).toISOString() },
  { id: "claude-sonnet-5-5", createdAt: new Date(NOW - 70 * DAY).toISOString() },
  { id: "claude-haiku-5-5", createdAt: new Date(NOW - 70 * DAY).toISOString() },
  { id: "claude-haiku-4-5-20251001", createdAt: new Date(NOW - 400 * DAY).toISOString() },
];
const CLI = ["claude-opus-5-6", "claude-opus-5-5", "claude-sonnet-5-6", "claude-sonnet-5-5", "claude-haiku-5-5", "claude-haiku-4-5"];
const CODEX: CodexRow[] = [
  { slug: "gpt-6.2-sol" },
  // Hidden, as a retiring model is in the real cache: its upgrade is still followed.
  { slug: "gpt-5.6-sol", replacement: "gpt-6.2-sol", listed: false },
  { slug: "gpt-6-luna" },
  { slug: "gpt-5.6-luna" },
];

function seed(): void {
  for (const t of ["model_follow_state", "activity_log", "tasks", "topics", "board_settings", "agent_profiles", "board_workflow_rules"]) db.run(`DELETE FROM ${t}`);
  db.run("INSERT OR IGNORE INTO app_settings (id) VALUES (1)");
  db.run("UPDATE app_settings SET claude_model = 'claude-opus-5-5[1m]', codex_model = 'gpt-5.6-sol', updated_at = ? WHERE id = 1", [STAMP]);
  const topic = (id: string, model: string, provider: string | null, archived = 0) =>
    db.run("INSERT INTO topics (id, name, slug, session_key, archived, created_at, updated_at, model, provider) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      [id, id, id, `sk-${id}`, archived, STAMP, STAMP, model, provider]);
  topic("native-opus", "claude-opus-5-5", "topics");
  topic("cli-opus", "claude-opus-5-5", "claude-code");
  topic("older", "claude-opus-4-8", "topics");
  topic("archived", "claude-opus-5-5", "topics", 1);
  topic("in-flight", "claude-opus-5-5", "topics");
  topic("on-card", "claude-opus-5-5", "topics");
  topic("sonnet", "claude-sonnet-5-5[1m]", "topics");
  topic("haiku", "claude-haiku-5-5", "topics");
  topic("codex-luna", "gpt-6-luna", "codex");
  const task = (id: string, model: string, status: string, topicId: string | null = null) =>
    db.run("INSERT INTO tasks (id, project_id, text, status, created_at, updated_at, model, assigned_topic_id) VALUES (?, 'p1', ?, ?, ?, ?, ?, ?)",
      [id, id, status, STAMP, STAMP, model, topicId]);
  task("todo-cli", "claude-code:claude-sonnet-5-5", "todo");
  task("done", "claude-opus-5-5", "done");
  task("running", "claude-opus-5-5", "in_progress", "on-card");
  task("codex", "codex:gpt-5.6-sol", "review");
  task("codex-older", "codex:gpt-5.6-luna", "todo");
  db.run("INSERT INTO board_settings (project_id, dispatch_model) VALUES ('p1', 'claude-code:claude-sonnet-5-5')");
  db.run("INSERT INTO agent_profiles (id, name, model_preference, created_at, updated_at) VALUES ('a1', 'a1', 'claude-opus-5-5', ?, ?)", [STAMP, STAMP]);
  db.run("INSERT INTO board_workflow_rules (scope, reviewer_models, updated_at) VALUES ('*', ?, ?)", [JSON.stringify({ primary: "claude-opus-5-5", fallback: "claude-sonnet-5-5" }), STAMP]);
  db.run("INSERT OR REPLACE INTO readable_view_settings (id, fallback_enabled, model) VALUES (1, 1, 'claude-sonnet-5-5')");
}

const topicModel = (id: string) => (db.query("SELECT model FROM topics WHERE id = ?").get(id) as { model: string }).model;
const taskModel = (id: string) => (db.query("SELECT model FROM tasks WHERE id = ?").get(id) as { model: string }).model;

function deps(over: Partial<FollowDeps> = {}): FollowDeps & { probed: string[] } {
  const probed: string[] = [];
  return {
    db,
    now: () => NOW,
    liveRows: async () => LIVE,
    cliModels: async () => CLI,
    codexModels: () => CODEX,
    inFlightSessionKeys: () => ["sk-in-flight"],
    probe: async (m) => { probed.push(m); return 200; },
    log: () => undefined,
    ...over,
    probed,
  };
}

beforeEach(seed);

describe("successor follow", () => {
  test("moves the previous-newest choices in every table, and leaves older, archived, busy and other-family ones", async () => {
    const d = deps();
    const result = await runModelFollow(d);

    expect(d.probed.sort()).toEqual(["claude-opus-5-6", "claude-sonnet-5-6"]);
    const settings = db.query("SELECT claude_model, codex_model, updated_at FROM app_settings WHERE id = 1").get() as Record<string, string>;
    expect(settings).toEqual({ claude_model: "claude-opus-5-6[1m]", codex_model: "gpt-6.2-sol", updated_at: STAMP });
    expect(topicModel("native-opus")).toBe("claude-opus-5-6");
    expect(topicModel("cli-opus")).toBe("claude-opus-5-6");
    expect(topicModel("sonnet")).toBe("claude-sonnet-5-6[1m]");
    expect(topicModel("older")).toBe("claude-opus-4-8");
    expect(topicModel("archived")).toBe("claude-opus-5-5");
    expect(topicModel("in-flight")).toBe("claude-opus-5-5");
    expect(topicModel("on-card")).toBe("claude-opus-5-5");
    expect(topicModel("haiku")).toBe("claude-haiku-5-5");
    expect(topicModel("codex-luna")).toBe("gpt-6-luna");
    expect(taskModel("todo-cli")).toBe("claude-code:claude-sonnet-5-6");
    expect(taskModel("done")).toBe("claude-opus-5-5");
    expect(taskModel("running")).toBe("claude-opus-5-5");
    expect(taskModel("codex")).toBe("codex:gpt-6.2-sol");
    expect(taskModel("codex-older")).toBe("codex:gpt-5.6-luna");
    expect((db.query("SELECT dispatch_model FROM board_settings WHERE project_id = 'p1'").get() as { dispatch_model: string }).dispatch_model).toBe("claude-code:claude-sonnet-5-6");
    expect((db.query("SELECT model_preference FROM agent_profiles WHERE id = 'a1'").get() as { model_preference: string }).model_preference).toBe("claude-opus-5-6");
    expect(JSON.parse((db.query("SELECT reviewer_models FROM board_workflow_rules WHERE scope = '*'").get() as { reviewer_models: string }).reviewer_models))
      .toEqual({ primary: "claude-opus-5-6", fallback: "claude-sonnet-5-6" });
    expect((db.query("SELECT model FROM readable_view_settings WHERE id = 1").get() as { model: string }).model).toBe("claude-sonnet-5-6");

    // updated_at is not an edit by anyone.
    expect((db.query("SELECT COUNT(*) AS n FROM topics WHERE updated_at != ?").get(STAMP) as { n: number }).n).toBe(0);
    expect((db.query("SELECT COUNT(*) AS n FROM tasks WHERE updated_at != ?").get(STAMP) as { n: number }).n).toBe(0);

    expect(result.counts).toEqual({ app_settings: 2, topics: 3, tasks: 2, board_settings: 1, agent_profiles: 1, board_workflow_rules: 2, readable_view_settings: 1 });
    // One audit row with every from/to, enough to undo it.
    const audit = db.query("SELECT category, metadata FROM activity_log").all() as Array<{ category: string; metadata: string }>;
    expect(audit).toHaveLength(1);
    expect(audit[0]!.category).toBe("models");
    expect(JSON.parse(audit[0]!.metadata).moves).toContainEqual({ ref: "topics:native-opus", from: "claude-opus-5-5", to: "claude-opus-5-6" });
  });

  test("a second run moves nothing and spends no request; a skipped chat moves once it is free", async () => {
    await runModelFollow(deps());
    const again = deps();
    const second = await runModelFollow(again);
    expect(second.applied).toEqual([]);
    expect(again.probed).toEqual([]);

    // The turn ended and the card left in_progress: their pending moves are owed.
    db.run("UPDATE tasks SET status = 'review' WHERE id = 'running'");
    const third = await runModelFollow(deps({ inFlightSessionKeys: () => [] }));
    expect(topicModel("in-flight")).toBe("claude-opus-5-6");
    expect(topicModel("on-card")).toBe("claude-opus-5-6");
    expect(taskModel("running")).toBe("claude-opus-5-6");
    expect(third.counts).toEqual({ topics: 2, tasks: 1 });
  });

  test("a choice picked again on the old version stays there", async () => {
    await runModelFollow(deps());
    db.run("UPDATE topics SET model = 'claude-opus-5-5' WHERE id = 'native-opus'");
    const again = await runModelFollow(deps());
    expect(again.applied).toEqual([]);
    expect(topicModel("native-opus")).toBe("claude-opus-5-5");
  });

  test("a probe that is not 200 moves nothing and records nothing; the next check retries", async () => {
    const refused = await runModelFollow(deps({ probe: async (m) => (m === "claude-opus-5-6" ? 400 : 200) }));
    expect(refused.refused).toEqual([{ line: "claude:opus", model: "claude-opus-5-6", status: 400 }]);
    expect(topicModel("native-opus")).toBe("claude-opus-5-5");
    expect(topicModel("sonnet")).toBe("claude-sonnet-5-6[1m]");
    expect(db.query("SELECT line FROM model_follow_state WHERE line = 'claude:opus'").get()).toBeNull();

    await runModelFollow(deps());
    expect(topicModel("native-opus")).toBe("claude-opus-5-6");
  });

  test("first run with a release older than 30 days only records the state", async () => {
    const old = LIVE.map((r) => ({ ...r, createdAt: new Date(NOW - 45 * DAY).toISOString() }));
    const d = deps({ liveRows: async () => old, codexModels: () => [] });
    const result = await runModelFollow(d);
    expect(result.applied).toEqual([]);
    expect(d.probed).toEqual([]);
    expect(topicModel("native-opus")).toBe("claude-opus-5-5");
    const state = db.query("SELECT followed FROM model_follow_state WHERE line = 'claude:opus'").get() as { followed: string };
    expect(state.followed).toBe("claude-opus-5-6");
  });

  test("a choice for Claude Code waits while the CLI does not name the new id", async () => {
    await runModelFollow(deps({ cliModels: async () => CLI.filter((id) => id !== "claude-sonnet-5-6") }));
    expect(taskModel("todo-cli")).toBe("claude-code:claude-sonnet-5-5");
    expect(topicModel("sonnet")).toBe("claude-sonnet-5-6[1m]");
    // The CLI updates: the owed choice moves.
    await runModelFollow(deps());
    expect(taskModel("todo-cli")).toBe("claude-code:claude-sonnet-5-6");
  });

  test("Codex moves only on a declared upgrade, never by comparing names", () => {
    const steps = planCodex(CODEX, new Map());
    expect(steps.map((s) => [s.from, s.to])).toEqual([[["gpt-5.6-sol"], "gpt-6.2-sol"]]);
    // A declared target the catalog does not list is not followed.
    expect(planCodex([{ slug: "gpt-5.6-sol", replacement: "gpt-7" }], new Map())).toEqual([]);
    expect(planCodex([{ slug: "gpt-5.6-sol", replacement: "gpt-7" }, { slug: "gpt-7", listed: false }], new Map())).toEqual([]);
  });

  test("next release: claude-opus-5-7 in the live list moves the 5.6 choices with no code edit", async () => {
    await runModelFollow(deps());
    db.run("UPDATE topics SET model = 'claude-opus-5-5' WHERE id = 'older'");
    const live = [{ id: "claude-opus-5-7", createdAt: new Date(NOW).toISOString() }, ...LIVE];
    const d = deps({ liveRows: async () => live, cliModels: async () => ["claude-opus-5-7", ...CLI], codexModels: () => [] });
    await runModelFollow(d);
    expect(d.probed).toEqual(["claude-opus-5-7"]);
    expect(topicModel("native-opus")).toBe("claude-opus-5-7");
    expect((db.query("SELECT claude_model FROM app_settings WHERE id = 1").get() as { claude_model: string }).claude_model).toBe("claude-opus-5-7[1m]");
    // 5.5 was not the newest before 5.7: it stays.
    expect(topicModel("older")).toBe("claude-opus-5-5");
    // Sonnet is another family: untouched by an Opus release.
    expect(topicModel("sonnet")).toBe("claude-sonnet-5-6[1m]");
  });
});

describe("pin values", () => {
  test("prefix and [1m] are kept", () => {
    expect(splitPin("claude-code:claude-opus-5-5[1m]")).toEqual({ prefix: "claude-code:", bare: "claude-opus-5-5", long: true });
    expect(movedValue("claude-code:claude-opus-5-5[1m]", "claude-opus-5-6")).toBe("claude-code:claude-opus-5-6[1m]");
    expect(movedValue("codex:gpt-5.6-sol", "gpt-6.2-sol")).toBe("codex:gpt-6.2-sol");
  });
});
