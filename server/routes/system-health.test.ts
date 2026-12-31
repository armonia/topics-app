// @covers SYSTEM-PAGE-01
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { closeDatabase, getDatabase, initDatabase } from "../../scripts/lib/db/db";
import { RED_BOUNCE_NOTE } from "../services/red-bounce";
import type { AppContext } from "../types";
import { createE2eRouter } from "./e2e";
import { createSystemHealthRouter } from "./system-health";

let root: string;
const saved: Record<string, string | undefined> = {};

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "system-health-route-"));
  const migrations = join(root, "runtime", "db", "migrations");
  mkdirSync(migrations, { recursive: true });
  const real = join(import.meta.dir, "..", "db", "migrations");
  for (const f of readdirSync(real)) if (f.endsWith(".sql")) writeFileSync(join(migrations, f), readFileSync(join(real, f), "utf-8"));
  initDatabase(root);
  // The route reads the agents' registry and memory from the person's folders: point both at empty ones.
  for (const key of ["JARVIS_CHANNELS_HOME", "CLAUDE_CONFIG_DIR"]) {
    saved[key] = process.env[key];
    const dir = join(root, key);
    mkdirSync(dir, { recursive: true });
    process.env[key] = dir;
  }
});

afterAll(() => {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try { closeDatabase(); } catch { /* already closed */ }
  rmSync(root, { recursive: true, force: true });
});

async function read(): Promise<{ problems: Array<{ id: string; type: string; sentence: string }>; types: string[] }> {
  const db = getDatabase();
  const router = createSystemHealthRouter({ db, json: (data) => Response.json(data) });
  const res = await router(new Request("http://x/api/system/agents-health"), new URL("http://x/api/system/agents-health"), "/api/system/agents-health", "GET");
  return (await res!.json()) as { problems: Array<{ id: string; type: string; sentence: string }>; types: string[] };
}

describe("GET /api/system/agents-health: consistency checks", () => {
  test("projects, notifications and rework show up as problems, and go away when the data is fixed", async () => {
    const db = getDatabase();
    const now = new Date().toISOString();
    const project = db.prepare("INSERT INTO projects (id, name, slug, path, archived, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)");
    project.run("p1", "Site", "site", "/work/site", 0, now, now);
    project.run("p2", "Site copy", "site-2", "/work/site/", 0, now, now);
    project.run("p3", "Old", "old", "/work/old", 1, now, now);
    db.run("INSERT INTO ui_state (key, value) VALUES ('sidebar-state', ?)", [JSON.stringify({ pinnedItems: ["project:/work/old", "project:/work/missing"] })]);
    db.run("INSERT INTO tasks (id, project_id, text, status, created_at, updated_at) VALUES ('t1', 'p1', 'card', 'done', ?, ?)", [now, now]);
    db.run("INSERT INTO notification_log (id, created_at, kind, title, target_kind, target_id, source, dedupe_key, group_key) VALUES ('n1', ?, 'chat-message', 'x', 'topic', 'nobody', 'push', 'chat:nobody', 'topic:nobody')", [now]);
    db.run("INSERT INTO notification_log (id, created_at, kind, title, target_kind, target_id, source, dedupe_key, group_key) VALUES ('n2', ?, 'task-review', 'x', 'task', 't1', 'push', 'task-review:t1', 'task:t1')", [now]);
    const comment = db.prepare("INSERT INTO task_comments (id, task_id, author, content, created_at) VALUES (?, 't1', 'system', ?, ?)");
    for (let i = 0; i < 16; i++) comment.run(`c${i}`, `${RED_BOUNCE_NOTE} (giro 1 di 3). Nessuno deve guardarla.`, now);
    comment.run("old", `${RED_BOUNCE_NOTE} (giro 1 di 3).`, "2020-01-01T00:00:00.000Z");

    const before = await read();
    expect(before.types).toEqual(expect.arrayContaining(["project-duplicate", "rework-high"]));
    const found = Object.fromEntries(before.problems.map((p) => [p.id, p.sentence]));
    expect(found["project-duplicate:path:p2"]).toContain("same path");
    expect(found["project-pin-archived:project:/work/old"]).toContain('"Old"');
    expect(found["project-pin-orphan:project:/work/missing"]).toContain("/work/missing");
    expect(found["notification-ghost-topic:all"]).toStartWith("1 unseen");
    expect(found["notification-stale-review:all"]).toStartWith("1 unseen");
    expect(found["rework-high:day"]).toBe("The server sent work back 16 times in the last 24 hours, most of all because of red checks.");

    // One note fewer puts the count at the threshold (15), which is not above it.
    db.run("DELETE FROM task_comments WHERE id = 'c0'");
    db.run("UPDATE notification_log SET seen_at = ?", [now]);
    db.run("UPDATE projects SET archived = 1 WHERE id = 'p2'");
    db.run("DELETE FROM ui_state");
    const after = await read();
    expect(after.problems.map((p) => p.type)).toEqual([]);
  });
});

describe("GET /api/system/agents-health: ?fresh=1", () => {
  test("the cached list is served for 30 s, and a fresh read shows a fix at once", async () => {
    const db = getDatabase();
    const router = createSystemHealthRouter({ db, json: (data) => Response.json(data) });
    const get = async (q: string) => {
      const url = new URL(`http://x/api/system/agents-health${q}`);
      const res = await router(new Request(url), url, "/api/system/agents-health", "GET");
      return ((await res!.json()) as { problems: Array<{ id: string }> }).problems.map((p) => p.id);
    };
    db.run("INSERT INTO ui_state (key, value) VALUES ('sidebar-state', ?)", [JSON.stringify({ pinnedItems: ["project:/work/fresh-missing"] })]);
    expect(await get("")).toContain("project-pin-orphan:project:/work/fresh-missing");
    db.run("DELETE FROM ui_state");
    expect(await get("")).toContain("project-pin-orphan:project:/work/fresh-missing");
    expect(await get("?fresh=1")).not.toContain("project-pin-orphan:project:/work/fresh-missing");
  });
});

describe("GET /api/system/agents-health: the Rust front", () => {
  test("its problem type is listed only with the switch on", async () => {
    const db = getDatabase();
    const oldFlag = process.env.TOPICS_RUST_FRONT;
    delete process.env.TOPICS_RUST_FRONT;
    try {
      expect((await read()).types).not.toContain("rust-front-down");
      db.run("INSERT INTO ui_state (key, value) VALUES ('settings', ?)", [JSON.stringify({ rustFrontEnabled: true })]);
      expect((await read()).types).toContain("rust-front-down");
    } finally {
      db.run("DELETE FROM ui_state WHERE key = 'settings'");
      if (oldFlag !== undefined) process.env.TOPICS_RUST_FRONT = oldFlag;
    }
  });
});

describe("the e2e reset and the cached health list", () => {
  test("a job without agent read before the reset is not served after it", async () => {
    const env = { TOPICS_E2E: process.env.TOPICS_E2E, DATA_DIR: process.env.DATA_DIR };
    process.env.TOPICS_E2E = "1";
    process.env.DATA_DIR = join(root, "e2e-data");
    try {
      const db = getDatabase();
      const ctx = { db, json: (data: unknown, status = 200) => Response.json(data, { status }) } as unknown as AppContext;
      const health = createSystemHealthRouter(ctx);
      const e2e = createE2eRouter(ctx);
      const call = async (router: typeof health, path: string, method: string) =>
        (await router(new Request(`http://x${path}`, { method }), new URL(`http://x${path}`), path, method))!;
      const jobsWithoutAgent = async () => {
        const body = (await (await call(health, "/api/system/agents-health", "GET")).json()) as { problems: Array<{ type: string }> };
        return body.problems.filter((p) => p.type === "job-without-agent").length;
      };

      expect((await call(e2e, "/api/test/checkpoint", "POST")).status).toBe(200);
      const now = new Date().toISOString();
      db.run(
        "INSERT INTO scheduled_jobs (id, name, schedule_json, action_json, enabled, created_at, updated_at) VALUES ('left-behind', 'Digest', '{}', ?, 0, ?, ?)",
        [JSON.stringify({ kind: "agent", prompt: "x" }), now, now],
      );
      expect(await jobsWithoutAgent()).toBe(1);

      expect((await call(e2e, "/api/test/reset", "POST")).status).toBe(200);
      expect(await jobsWithoutAgent()).toBe(0);
    } finally {
      for (const [key, value] of Object.entries(env)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });
});
