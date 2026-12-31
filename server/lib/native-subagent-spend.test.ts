/** @covers SUBAGENT-37, SUBAGENT-39, SUBAGENT-40 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { closeDatabase, getDatabase, initDatabase } from "../../scripts/lib/db/db";
import { freshProjectQuota, setProjectQuotaRunnerForTests, type ProjectQuotaReading } from "../usage/project-quota";
import { raiseSpendCap, recordChildTurnUsage, spendCapVerdict, subagentCaps } from "./native-subagent-spend";
import type { StoredMessage } from "../types";

let root = "";
// The ceiling variables of a live server override the defaults read here, and a delivery check inherits them.
let inherited: Array<[string, string | undefined]> = [];
beforeAll(() => {
  inherited = Object.entries(process.env).filter(([n]) => /^TOPICS_SUBAGENT_.*CAP/.test(n));
  for (const [n] of inherited) delete process.env[n];
  root = mkdtempSync(join(tmpdir(), "subagent-spend-"));
  initDatabase(resolve(import.meta.dir, "../.."), root);
});
afterAll(() => {
  for (const [n, v] of inherited) process.env[n] = v;
  try { closeDatabase(); } catch { /* not opened */ }
  rmSync(root, { recursive: true, force: true });
});

const turn = (cents: number): StoredMessage => ({
  id: crypto.randomUUID(), role: "assistant", content: "x", timestamp: new Date().toISOString(),
  usagePromptTokens: 1000, usageCompletionTokens: 100, cacheReadTokens: 800, costCents: cents,
} as StoredMessage);

function addMsg(sessionKey: string, cents: number): void {
  getDatabase().query(
    "INSERT INTO messages (id, session_key, role, content, timestamp, cost_cents) VALUES (?, ?, 'assistant', 'x', ?, ?)",
  ).run(crypto.randomUUID(), sessionKey, new Date().toISOString(), cents);
}
function addChild(id: string, sessionKey: string, parent: string): void {
  getDatabase().query(
    "INSERT INTO subagents (id, parent_session_key, name, cwd, created_at, runtime, session_key, state) VALUES (?, ?, ?, '/p', ?, 'topics', ?, 'running')",
  ).run(id, parent, id, new Date().toISOString(), sessionKey);
}

describe("child turn ledger", () => {
  test("a finished turn files one usage row under the child's cwd", () => {
    expect(recordChildTurnUsage(getDatabase(), { sessionKey: "topic:ledger1", cwd: "/work/proj", model: "claude-sonnet-5-5" }, [turn(120), turn(30)])).toBe(true);
    const r = getDatabase().query("SELECT * FROM usage_records WHERE session_key = 'topic:ledger1'").all() as Array<Record<string, unknown>>;
    expect(r).toHaveLength(1);
    expect(r[0]).toMatchObject({ project_path: "/work/proj", purpose: "subagent", input_tokens: 2000, output_tokens: 200, cache_read_tokens: 1600, measured: 1 });
    expect(r[0]!.cost_usd).toBeCloseTo(1.5);
  });
  test("a turn with no measured tokens files nothing", () => {
    expect(recordChildTurnUsage(getDatabase(), { sessionKey: "topic:ledger2", cwd: "/w", model: null }, [{ id: "a", role: "assistant", content: "", timestamp: "" } as StoredMessage])).toBe(false);
  });
});

describe("spend ceiling", () => {
  test("a child under its ceiling runs on", () => {
    addChild("c1", "topic:cap-c1", "topic:cap-chat");
    addMsg("topic:cap-c1", 100);
    expect(spendCapVerdict(getDatabase(), "topic:cap-c1", { child: 5, chain: 0 }).over).toBe(false);
  });
  test("a low ceiling stops it and the detail names the amounts", () => {
    addMsg("topic:cap-c1", 600);
    const v = spendCapVerdict(getDatabase(), "topic:cap-c1", { child: 5, chain: 0 });
    expect(v.over).toBe(true);
    expect(v.detail).toContain("sub-agent ceiling per sub-agent, grandchildren included reached. To go on");
    getDatabase().query("UPDATE messages SET usage_prompt_tokens = 450000, usage_completion_tokens = 50000 WHERE session_key = 'topic:cap-c1'").run();
    const said = spendCapVerdict(getDatabase(), "topic:cap-c1", { child: 5, chain: 0 }).detail;
    expect(said).toContain("reached: 1 M tokens (ceiling ≈714 k tokens)");
    expect(said).not.toContain("$");
  });
  test("grandchildren count toward the chain ceiling", () => {
    addChild("g1", "topic:cap-g1", "topic:cap-c1");
    addMsg("topic:cap-g1", 5000);
    const v = spendCapVerdict(getDatabase(), "topic:cap-g1", { child: 0, chain: 20 });
    expect(v.over).toBe(true);
    expect(v.detail).toContain("chain");
  });
});

describe("child turns in the project totals, counted once", () => {
  const msg = (sk: string, id: string, ts: string) => getDatabase().query(
    "INSERT INTO messages (id, session_key, role, content, timestamp, cost_cents, usage_prompt_tokens, usage_completion_tokens, cache_read_tokens, cache_creation_tokens) VALUES (?, ?, 'assistant', 'x', ?, 50, 1000, 100, 800, 0)",
  ).run(id, sk, ts);

  test("the turn moves from the chat's project to the folder the child worked in, and the total does not change", async () => {
    const { projectUsage } = await import("../usage/project-usage");
    const db = getDatabase();
    db.query("INSERT INTO topics (id, name, slug, created_at, updated_at, session_key, project_path, provider) VALUES ('dd1', 'dd1', 'dd1', '2026-12-20T00:00:00Z', '2026-12-20T00:00:00Z', 'topic:dd1', '/work/chat-project', 'topics')").run();
    msg("topic:dd1", "dd-m1", new Date(Date.now() - 5000).toISOString());
    const at = (path: string) => projectUsage(db).projects.find((p) => p.projectPath === path)?.totalTokens ?? 0;
    const before = { chat: at("/work/chat-project"), dark: at("/work/darkroom"), all: projectUsage(db).totals.totalTokens };
    expect(before.chat).toBeGreaterThan(0);
    expect(before.dark).toBe(0);

    recordChildTurnUsage(db, { sessionKey: "topic:dd1", cwd: "/work/darkroom", model: "claude-sonnet-5-5" }, [turn(50)]);

    expect(at("/work/darkroom")).toBeGreaterThan(0);
    expect(at("/work/chat-project")).toBe(0);
    expect(projectUsage(db).totals.totalTokens).toBe(before.all);
  });

  test("a turn still running (a message after the last ledger row) stays on messages", async () => {
    const { projectUsage } = await import("../usage/project-usage");
    const db = getDatabase();
    const all = projectUsage(db).totals.totalTokens;
    msg("topic:dd1", "dd-m2", new Date(Date.now() + 60_000).toISOString());
    expect(projectUsage(db).totals.totalTokens).toBeGreaterThan(all);
  });
});

describe("one chat spawning many children (the 14 December case)", () => {
  test("42 siblings under 15 USD each pass no per-child ceiling, the chat's ceiling stops them", () => {
    for (let i = 0; i < 42; i++) {
      addChild(`sib-${i}`, `topic:sib${i}`, "topic:mother");
      addMsg(`topic:sib${i}`, 570);
    }
    const db = getDatabase();
    expect(spendCapVerdict(db, "topic:sib0", { child: 15, chain: 40 }).over).toBe(false);
    const v = spendCapVerdict(db, "topic:sib41", { child: 15, chain: 40, parent: 50 });
    expect(v.over).toBe(true);
    expect(v.detail).toContain("parent chat");
  });

  test("spend older than the window does not count against the chat", () => {
    const db = getDatabase();
    addChild("old-1", "topic:old1", "topic:quiet-mother");
    db.query("INSERT INTO messages (id, session_key, role, content, timestamp, cost_cents) VALUES (?, 'topic:old1', 'assistant', 'x', ?, 9000)")
      .run(crypto.randomUUID(), new Date(Date.now() - 3 * 86_400_000).toISOString());
    expect(spendCapVerdict(db, "topic:old1", { child: 0, chain: 0, parent: 50 }).over).toBe(false);
  });
});

describe("ceilings in three units (card af683036)", () => {
  /** A shared reading where the account lost `points` over 1M of token weight. */
  const measure = async (points: number) => {
    setProjectQuotaRunnerForTests(async () => ({ quotaHistory: true, projects: [{ projectId: null, projectPath: null, points7d: points, weighted7d: 1_000_000 }] }) as unknown as ProjectQuotaReading);
    await freshProjectQuota(getDatabase());
  };
  const weigh = (key: string, tokens: number) => getDatabase().query("UPDATE messages SET usage_prompt_tokens = ? WHERE session_key = ?").run(tokens, `topic:${key}`);
  afterAll(() => setProjectQuotaRunnerForTests());

  const seed = (key: string, parent: string, cents: number) => {
    addChild(`u-${key}`, `topic:${key}`, parent);
    addMsg(`topic:${key}`, cents);
  };
  test("currency: 10 USD spent passes a 5 USD ceiling, said in tokens while no rate is known", () => {
    seed("cur", "topic:u-mother-cur", 1000);
    const v = spendCapVerdict(getDatabase(), "topic:cur", { unit: "currency", child: 5, chain: 0 });
    expect(v.over).toBe(true);
    expect(v.detail).toContain("sub-agent ceiling per sub-agent, grandchildren included reached. To go on");
    getDatabase().query("UPDATE messages SET usage_prompt_tokens = 900000, usage_completion_tokens = 100000 WHERE session_key = 'topic:cur'").run();
    expect(spendCapVerdict(getDatabase(), "topic:cur", { unit: "currency", child: 5, chain: 0 }).detail).toContain("reached: 1 M tokens (ceiling ≈500 k tokens)");
    getDatabase().query("UPDATE messages SET usage_prompt_tokens = NULL, usage_completion_tokens = NULL WHERE session_key = 'topic:cur'").run();
  });
  test("pct with no measured ratio stops nothing: no fixed exchange rate turns dollars into points", () => {
    weigh("cur", 1_000_000);
    expect(spendCapVerdict(getDatabase(), "topic:cur", { unit: "pct", child: 0.1, chain: 0 }).over).toBe(false);
  });
  test("pct: 1M of weight is 2.5% of the week and passes a 2% ceiling, with no dollar in the message", async () => {
    await measure(2.5);
    const v = spendCapVerdict(getDatabase(), "topic:cur", { unit: "pct", child: 2, chain: 0 });
    expect(v.over).toBe(true);
    expect(v.detail).toContain("2.5% of the week");
    expect(v.detail).toContain("ceiling 2%");
    expect(v.detail).not.toContain("$");
    expect(spendCapVerdict(getDatabase(), "topic:cur", { unit: "pct", child: 3, chain: 0 }).over).toBe(false);
  });
  test("points: the same number as pct, and a reading that cannot tell keeps the last ratio", async () => {
    await measure(0);
    const v = spendCapVerdict(getDatabase(), "topic:cur", { unit: "points", child: 2, chain: 0 });
    expect(v.over).toBe(true);
    expect(v.detail).toContain("2.5%");
  });
  test("the parent chat ceiling in pct, and an unblock lifts it for that chat", async () => {
    const db = getDatabase();
    seed("par", "topic:u-mother-par", 2000);
    await measure(2.5);
    weigh("par", 2_000_000);
    const caps = { unit: "pct" as const, child: 0, chain: 0, parent: 4 };
    const v = spendCapVerdict(db, "topic:par", caps);
    expect(v.over).toBe(true);
    expect(v.detail).toContain("5% of the week");
    expect(v.detail).toContain("per parent chat in 24 hours");
    expect(raiseSpendCap(db, "topic:u-mother-par")).toBe(1);
    expect(spendCapVerdict(db, "topic:par", caps).over).toBe(false);
  });
  test("subagentCaps: Settings columns and the unit's own defaults", () => {
    const db = getDatabase();
    expect(subagentCaps(db)).toMatchObject({ unit: "pct", child: 4, chain: 10, parent: 12 });
    db.query("UPDATE app_settings SET subagent_cap_unit = 'currency', subagent_parent_cap = 80 WHERE id = 1").run();
    expect(subagentCaps(db)).toMatchObject({ unit: "currency", child: 15, chain: 40, parent: 80 });
    db.query("UPDATE app_settings SET subagent_cap_unit = NULL, subagent_parent_cap = NULL WHERE id = 1").run();
  });
});
