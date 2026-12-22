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
  for (const t of ["model_follow_state", "model_follow_moves", "activity_log", "task_fallback_moves", "tasks", "topics", "board_settings", "agent_profiles", "board_workflow_rules"]) db.run(`DELETE FROM ${t}`);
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
    // One summary row: counts only, the from/to live in model_follow_moves.
    const audit = db.query("SELECT category, metadata FROM activity_log").all() as Array<{ category: string; metadata: string }>;
    expect(audit).toHaveLength(1);
    expect(audit[0]!.category).toBe("models");
    expect(JSON.parse(audit[0]!.metadata)).toEqual({ counts: result.counts });
  });

  test("every moved choice is kept with its exact from and to, past the activity log", async () => {
    // The chat is changed after the pins were read: the compare-and-set leaves it alone.
    const result = await runModelFollow(deps({
      probe: async () => {
        db.run("UPDATE topics SET model = 'claude-opus-4-8' WHERE id = 'cli-opus'");
        return 200;
      },
    }));
    const kept = () => db.query("SELECT line, ref, from_value, to_value, moved_at FROM model_follow_moves ORDER BY id").all() as Array<Record<string, string>>;
    const rows = kept();
    expect(rows.map((r) => ({ ref: r.ref, from: r.from_value, to: r.to_value }))).toEqual(result.applied);
    const at = new Date(NOW).toISOString();
    expect(rows).toContainEqual({ line: "claude:opus", ref: "app_settings:claude_model", from_value: "claude-opus-5-5[1m]", to_value: "claude-opus-5-6[1m]", moved_at: at });
    expect(rows).toContainEqual({ line: "claude:sonnet", ref: "tasks:todo-cli", from_value: "claude-code:claude-sonnet-5-5", to_value: "claude-code:claude-sonnet-5-6", moved_at: at });
    expect(rows.filter((r) => r.ref === "topics:cli-opus")).toEqual([]);

    db.run("DELETE FROM activity_log");
    await runModelFollow(deps());
    expect(kept()).toEqual(rows);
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
    const steps = planCodex(CODEX, new Map(), NOW);
    expect(steps.map((s) => [s.from, s.to])).toEqual([[["gpt-5.6-sol"], "gpt-6.2-sol"]]);
    // A declared target the catalog does not list is not followed.
    expect(planCodex([{ slug: "gpt-5.6-sol", replacement: "gpt-7" }], new Map(), NOW)).toEqual([]);
    expect(planCodex([{ slug: "gpt-5.6-sol", replacement: "gpt-7" }, { slug: "gpt-7", listed: false }], new Map(), NOW)).toEqual([]);
  });

  test("next release: claude-opus-5-7 in the live list moves the 5.6 choices with no code edit", async () => {
    await runModelFollow(deps());
    // Picked on purpose after 5.6 was out: a chat created then, on 5.5.
    db.run("INSERT INTO topics (id, name, slug, session_key, archived, created_at, updated_at, model, provider) VALUES ('picked-later', 'p', 'p', 'sk-picked-later', 0, ?, ?, 'claude-opus-5-5', 'topics')",
      [new Date(NOW + 60_000).toISOString(), new Date(NOW + 60_000).toISOString()]);
    const live = [{ id: "claude-opus-5-7", createdAt: new Date(NOW).toISOString() }, ...LIVE];
    const d = deps({ liveRows: async () => live, cliModels: async () => ["claude-opus-5-7", ...CLI], codexModels: () => [] });
    await runModelFollow(d);
    expect(d.probed).toEqual(["claude-opus-5-7"]);
    expect(topicModel("native-opus")).toBe("claude-opus-5-7");
    expect((db.query("SELECT claude_model FROM app_settings WHERE id = 1").get() as { claude_model: string }).claude_model).toBe("claude-opus-5-7[1m]");
    // 5.5 was not the newest before 5.7, and that pick came after the line left it: it stays.
    expect(topicModel("picked-later")).toBe("claude-opus-5-5");
    expect(topicModel("older")).toBe("claude-opus-4-8");
    // Sonnet is another family: untouched by an Opus release.
    expect(topicModel("sonnet")).toBe("claude-sonnet-5-6[1m]");
  });
});

describe("a card and the chats it runs in move together", () => {
  const archivedTopic = (id: string, model: string, provider: string) =>
    db.run("INSERT INTO topics (id, name, slug, session_key, archived, created_at, updated_at, model, provider) VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?)",
      [id, id, id, `sk-${id}`, STAMP, STAMP, model, provider]);
  const card = (id: string, model: string, status: string, topicId: string | null, extra: { blockedBy?: string; reuse?: number } = {}) =>
    db.run("INSERT INTO tasks (id, project_id, text, status, created_at, updated_at, model, assigned_topic_id, blocked_by_task_id, reuse_blocker_context) VALUES (?, 'p1', ?, ?, ?, ?, ?, ?, ?, ?)",
      [id, id, status, STAMP, STAMP, model, topicId, extra.blockedBy ?? null, extra.reuse ?? 0]);

  test("an open card's archived chat moves with the card, and waits when the card waits", async () => {
    archivedTopic("review-chat", "claude-sonnet-5-5", "claude-code");
    card("review-card", "claude-code:claude-sonnet-5-5", "review", "review-chat");
    // The chat is mid-turn: its card waits with it.
    archivedTopic("busy-chat", "claude-opus-5-5", "topics");
    card("busy-card", "claude-opus-5-5", "todo", "busy-chat");
    // The card waits for the CLI: its chat (on the native engine) waits with it.
    archivedTopic("cli-chat", "claude-opus-5-5", "topics");
    card("cli-card", "claude-code:claude-opus-5-5", "backlog", "cli-chat");
    // A done card's chat stays where it was.
    archivedTopic("done-chat", "claude-opus-5-5", "topics");
    card("done-card", "claude-opus-5-5", "done", "done-chat");

    await runModelFollow(deps({
      inFlightSessionKeys: () => ["sk-busy-chat"],
      cliModels: async () => CLI.filter((id) => id !== "claude-opus-5-6"),
    }));
    expect([taskModel("review-card"), topicModel("review-chat")]).toEqual(["claude-code:claude-sonnet-5-6", "claude-sonnet-5-6"]);
    expect([taskModel("busy-card"), topicModel("busy-chat")]).toEqual(["claude-opus-5-5", "claude-opus-5-5"]);
    expect([taskModel("cli-card"), topicModel("cli-chat")]).toEqual(["claude-code:claude-opus-5-5", "claude-opus-5-5"]);
    expect(topicModel("done-chat")).toBe("claude-opus-5-5");

    // Both free now: they move together at the next check.
    await runModelFollow(deps({ inFlightSessionKeys: () => [] }));
    expect([taskModel("busy-card"), topicModel("busy-chat")]).toEqual(["claude-opus-5-6", "claude-opus-5-6"]);
    expect([taskModel("cli-card"), topicModel("cli-chat")]).toEqual(["claude-code:claude-opus-5-6", "claude-opus-5-6"]);
  });

  test("a card that rides its blocker's chat moves that chat too, even when the blocker is done", async () => {
    archivedTopic("blocker-chat", "claude-opus-5-5", "topics");
    card("blocker", "claude-opus-5-5", "done", "blocker-chat");
    card("dependent", "claude-opus-5-5", "todo", null, { blockedBy: "blocker", reuse: 1 });
    await runModelFollow(deps());
    expect(taskModel("dependent")).toBe("claude-opus-5-6");
    expect(topicModel("blocker-chat")).toBe("claude-opus-5-6");
    expect(taskModel("blocker")).toBe("claude-opus-5-5");
  });

  test("the way back of a fallback move follows too, both columns", async () => {
    card("fell-back", "claude-sonnet-5-5", "todo", null);
    card("on-codex", "codex:gpt-6.2-sol", "todo", null);
    db.run("INSERT INTO task_fallback_moves (task_id, from_model, engine, to_model, moved_at) VALUES ('fell-back', 'codex:gpt-6-luna', 'codex', 'claude-sonnet-5-5', ?)", [STAMP]);
    db.run("INSERT INTO task_fallback_moves (task_id, from_model, engine, to_model, moved_at) VALUES ('on-codex', 'claude-opus-5-5', 'claude', 'codex:gpt-6.2-sol', ?)", [STAMP]);
    await runModelFollow(deps());
    const row = (id: string) => db.query("SELECT from_model, to_model FROM task_fallback_moves WHERE task_id = ?").get(id);
    expect(taskModel("fell-back")).toBe("claude-sonnet-5-6");
    expect(row("fell-back")).toEqual({ from_model: "codex:gpt-6-luna", to_model: "claude-sonnet-5-6" });
    expect(row("on-codex")).toEqual({ from_model: "claude-opus-5-6", to_model: "codex:gpt-6.2-sol" });
  });
});

describe("a choice the follow never saw (hidden at the follow, visible again later)", () => {
  const LATER = NOW + 6 * 60 * 60_000;
  const at = (ms: number) => () => ms;
  const moveRows = (ref: string) => (db.query("SELECT line, from_value, to_value FROM model_follow_moves WHERE ref = ?").all(ref) as Array<{ line: string; from_value: string; to_value: string }>);
  const reopenTopic = (id: string) => db.run("UPDATE topics SET archived = 0 WHERE id = ?", [id]);

  test("a chat archived at the follow and reopened later moves, and gets its move row", async () => {
    await runModelFollow(deps());
    expect(topicModel("archived")).toBe("claude-opus-5-5");
    reopenTopic("archived");
    const result = await runModelFollow(deps({ now: at(LATER) }));
    expect(topicModel("archived")).toBe("claude-opus-5-6");
    expect(result.applied.map((a) => a.ref)).toContain("topics:archived");
    expect(moveRows("topics:archived")).toEqual([{ line: "claude:opus", from_value: "claude-opus-5-5", to_value: "claude-opus-5-6" }]);
  });

  test("a card archived at the follow and reopened later moves with its chat, and waits with it", async () => {
    db.run("INSERT INTO topics (id, name, slug, session_key, archived, created_at, updated_at, model, provider) VALUES ('shelved-chat', 'c', 'c', 'sk-shelved-chat', 1, ?, ?, 'claude-sonnet-5-5', 'topics')", [STAMP, STAMP]);
    db.run("INSERT INTO tasks (id, project_id, text, status, created_at, updated_at, model, assigned_topic_id, archived) VALUES ('shelved', 'p1', 's', 'review', ?, ?, 'claude-code:claude-sonnet-5-5', 'shelved-chat', 1)", [STAMP, STAMP]);
    await runModelFollow(deps());
    expect([taskModel("shelved"), topicModel("shelved-chat")]).toEqual(["claude-code:claude-sonnet-5-5", "claude-sonnet-5-5"]);
    db.run("UPDATE tasks SET archived = 0 WHERE id = 'shelved'");
    // The chat is mid-turn: the card waits with it.
    await runModelFollow(deps({ now: at(LATER), inFlightSessionKeys: () => ["sk-shelved-chat"] }));
    expect([taskModel("shelved"), topicModel("shelved-chat")]).toEqual(["claude-code:claude-sonnet-5-5", "claude-sonnet-5-5"]);
    await runModelFollow(deps({ now: at(LATER + 60_000), inFlightSessionKeys: () => [] }));
    expect([taskModel("shelved"), topicModel("shelved-chat")]).toEqual(["claude-code:claude-sonnet-5-6", "claude-sonnet-5-6"]);
  });

  test("a chat moved by the follow and set back by hand stays on the old version", async () => {
    await runModelFollow(deps());
    expect(topicModel("native-opus")).toBe("claude-opus-5-6");
    db.run("UPDATE topics SET model = 'claude-opus-5-5' WHERE id = 'native-opus'");
    reopenTopic("archived");
    await runModelFollow(deps({ now: at(LATER) }));
    expect(topicModel("native-opus")).toBe("claude-opus-5-5");
    expect(topicModel("archived")).toBe("claude-opus-5-6");
  });

  test("a chat created after the follow on the old version stays there", async () => {
    await runModelFollow(deps());
    db.run("INSERT INTO topics (id, name, slug, session_key, archived, created_at, updated_at, model, provider) VALUES ('fresh', 'f', 'f', 'sk-fresh', 0, ?, ?, 'claude-opus-5-5', 'topics')",
      [new Date(NOW + 60_000).toISOString(), new Date(NOW + 60_000).toISOString()]);
    reopenTopic("archived");
    await runModelFollow(deps({ now: at(LATER) }));
    expect(topicModel("fresh")).toBe("claude-opus-5-5");
    expect(topicModel("archived")).toBe("claude-opus-5-6");
  });

  test("a check that only settles pending choices keeps the previous version, and a second check moves nothing", async () => {
    await runModelFollow(deps());
    // The chat that was mid-turn moves at the next check: a pending-only step must not forget `previous`.
    await runModelFollow(deps({ now: at(NOW + 60_000), inFlightSessionKeys: () => [] }));
    expect(topicModel("in-flight")).toBe("claude-opus-5-6");
    expect(JSON.parse((db.query("SELECT history FROM model_follow_state WHERE line = 'claude:opus'").get() as { history: string }).history))
      .toEqual([{ from: "claude-opus-5-5", at: new Date(NOW).toISOString() }]);
    reopenTopic("archived");
    const first = await runModelFollow(deps({ now: at(LATER) }));
    expect(first.applied.map((a) => a.ref)).toEqual(["topics:archived"]);
    const again = deps({ now: at(LATER + 6 * 60 * 60_000) });
    const second = await runModelFollow(again);
    expect(second.applied).toEqual([]);
    expect(again.probed).toEqual([]);
  });
});

describe("a choice the follow never saw, several releases later", () => {
  const H = 60 * 60_000;
  const at = (ms: number) => () => ms;
  const LIVE_57 = [{ id: "claude-opus-5-7", createdAt: new Date(NOW + 10 * H).toISOString() }, ...LIVE];
  const CLI_57 = ["claude-opus-5-7", ...CLI];
  const with57 = (ms: number, over: Partial<FollowDeps> = {}) => deps({ now: at(ms), liveRows: async () => LIVE_57, cliModels: async () => CLI_57, ...over });
  const setArchived = (id: string, archived: number) => db.run("UPDATE topics SET archived = ? WHERE id = ?", [archived, id]);
  const fromValues = (ref: string) => (db.query("SELECT from_value, to_value FROM model_follow_moves WHERE ref = ? ORDER BY id").all(ref) as Array<{ from_value: string; to_value: string }>);

  test("two releases back: archived on 5.5 through 5.6 and 5.7, reopened, goes straight to 5.7", async () => {
    await runModelFollow(deps());
    await runModelFollow(with57(NOW + 12 * H));
    expect(topicModel("archived")).toBe("claude-opus-5-5");
    setArchived("archived", 0);
    await runModelFollow(with57(NOW + 18 * H));
    expect(topicModel("archived")).toBe("claude-opus-5-7");
    expect(fromValues("topics:archived")).toEqual([{ from_value: "claude-opus-5-5", to_value: "claude-opus-5-7" }]);
  });

  test("moved to 5.6, archived on 5.6 through the 5.7 follow, reopened: goes to 5.7", async () => {
    await runModelFollow(deps());
    expect(topicModel("native-opus")).toBe("claude-opus-5-6");
    setArchived("native-opus", 1);
    await runModelFollow(with57(NOW + 12 * H));
    expect(topicModel("native-opus")).toBe("claude-opus-5-6");
    setArchived("native-opus", 0);
    await runModelFollow(with57(NOW + 18 * H));
    expect(topicModel("native-opus")).toBe("claude-opus-5-7");
  });

  test("a choice moved from 5.5 and set back to 5.5 by hand stays there after the 5.7 follow too", async () => {
    await runModelFollow(deps());
    db.run("UPDATE topics SET model = 'claude-opus-5-5' WHERE id = 'native-opus'");
    await runModelFollow(with57(NOW + 12 * H));
    setArchived("archived", 0);
    await runModelFollow(with57(NOW + 18 * H));
    expect(topicModel("native-opus")).toBe("claude-opus-5-5");
    expect(topicModel("archived")).toBe("claude-opus-5-7");
  });

  test("a chat on a version the line never followed from stays, reopened or not", async () => {
    db.run("INSERT INTO topics (id, name, slug, session_key, archived, created_at, updated_at, model, provider) VALUES ('ancient', 'a', 'a', 'sk-ancient', 1, ?, ?, 'claude-opus-4-8', 'topics')", [STAMP, STAMP]);
    await runModelFollow(deps());
    await runModelFollow(with57(NOW + 12 * H));
    setArchived("ancient", 0);
    setArchived("archived", 0);
    await runModelFollow(with57(NOW + 18 * H));
    expect(topicModel("ancient")).toBe("claude-opus-4-8");
    expect(topicModel("older")).toBe("claude-opus-4-8");
    expect(topicModel("archived")).toBe("claude-opus-5-7");
  });

  test("reopened right before the check that brings 5.7: on 5.7 within two checks, then nothing moves", async () => {
    await runModelFollow(deps());
    setArchived("archived", 0);
    await runModelFollow(with57(NOW + 12 * H));
    await runModelFollow(with57(NOW + 18 * H));
    expect(topicModel("archived")).toBe("claude-opus-5-7");
    const again = with57(NOW + 24 * H);
    const result = await runModelFollow(again);
    expect(result.applied).toEqual([]);
    expect(again.probed).toEqual([]);
  });
});

describe("pin values", () => {
  test("prefix and [1m] are kept", () => {
    expect(splitPin("claude-code:claude-opus-5-5[1m]")).toEqual({ prefix: "claude-code:", bare: "claude-opus-5-5", long: true });
    expect(movedValue("claude-code:claude-opus-5-5[1m]", "claude-opus-5-6")).toBe("claude-code:claude-opus-5-6[1m]");
    expect(movedValue("codex:gpt-5.6-sol", "gpt-6.2-sol")).toBe("codex:gpt-6.2-sol");
  });
});
