/**
 * `GET`/`POST /api/projects/quota-limit`: the project menu's 24h limit
 * (project quota, USAGE-32).
 * @covers USAGE-32
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import type { AppContext } from "../types";
import { createProjectsRouter } from "./projects";
import { PROJECT_QUOTA_SCHEMA } from "../../tests/helpers/project-quota-schema";

const MIGRATION = PROJECT_QUOTA_SCHEMA;

function matchRoute(pathname: string, pattern: string): Record<string, string> | null {
  const pp = pattern.split("/"), xp = pathname.split("/");
  if (pp.length !== xp.length) return null;
  const params: Record<string, string> = {};
  for (let i = 0; i < pp.length; i++) {
    if (pp[i]!.startsWith(":")) params[pp[i]!.slice(1)] = decodeURIComponent(xp[i]!);
    else if (pp[i] !== xp[i]) return null;
  }
  return params;
}

let db: Database;
let router: (req: Request, url: URL, pathname: string, method: string) => Promise<Response | null>;

function get(path: string) {
  const url = new URL(`http://x/api/projects/quota-limit?path=${encodeURIComponent(path)}`);
  return router(new Request(url), url, "/api/projects/quota-limit", "GET");
}
function send(path: string, body: unknown) {
  const url = new URL(`http://x${path}`);
  return router(new Request(url, { method: "POST", body: JSON.stringify(body) }), url, path, "POST");
}
function post(body: unknown) {
  return send("/api/projects/quota-limit", body);
}

beforeEach(() => {
  db = new Database(":memory:");
  db.run(`CREATE TABLE projects (id TEXT PRIMARY KEY, slug TEXT NOT NULL DEFAULT '', path TEXT NOT NULL, archived INTEGER NOT NULL DEFAULT 0)`);
  db.run(`CREATE TABLE worktrees (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, abs_path TEXT NOT NULL)`);
  db.exec(MIGRATION);
  const ctx = {
    db,
    json: (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } }),
    readJSON: (req: Request) => req.json().catch(() => null),
    matchRoute,
    errorResponse: (status: number, error: string) => new Response(JSON.stringify({ error }), { status, headers: { "Content-Type": "application/json" } }),
    broadcastToAll: () => {},
  } as unknown as AppContext;
  router = createProjectsRouter(ctx) as typeof router;
});

afterEach(() => { db.close(); });

describe("GET /api/projects/quota-limit", () => {
  test("a project never configured reads the default share as points: a fixed base, no quota history needed", async () => {
    const res = await get("/proj/a");
    expect(await res!.json()).toEqual({ limit: 10, unit: "pct", value: 10, chosen: false });
  });
});

describe("POST /api/projects/quota-limit", () => {
  test("writes the choice in its unit and reads it back", async () => {
    const res = await post({ path: "/proj/a", limit: 20, unit: "points" });
    // `points` is still accepted in, but it is the same number as `pct`, so it reads back as `pct`.
    expect(await res!.json()).toEqual({ limit: 20, unit: "pct", value: 20, chosen: true });
    expect(await (await get("/proj/a"))!.json()).toEqual({ limit: 20, unit: "pct", value: 20, chosen: true });
  });

  test("a row saved with `points` before this change reads as `pct`", async () => {
    await post({ path: "/proj/a", limit: 20, unit: "pct" });
    db.run(`UPDATE project_quota SET limit_unit = 'points'`);
    expect(await (await get("/proj/a"))!.json()).toEqual({ limit: 20, unit: "pct", value: 20, chosen: true });
  });

  test("a percentage is stored as written and the unit sticks until it is changed", async () => {
    await post({ path: "/proj/a", limit: 40, unit: "pct" });
    expect(await (await get("/proj/a"))!.json()).toMatchObject({ unit: "pct", value: 40, chosen: true });
    await post({ path: "/proj/a", limit: 10 });
    expect(await (await get("/proj/a"))!.json()).toMatchObject({ unit: "pct", value: 10 });
  });

  test("null clears the limit (no limit)", async () => {
    await post({ path: "/proj/a", limit: 20, unit: "points" });
    const res = await post({ path: "/proj/a", limit: null });
    expect(await res!.json()).toMatchObject({ limit: null, value: null, chosen: true });
  });

  test("a value outside the steps of its unit is refused", async () => {
    expect((await post({ path: "/proj/a", limit: 7, unit: "points" }))!.status).toBe(400);
    expect((await post({ path: "/proj/a", limit: 20, unit: "euros" }))!.status).toBe(400);
  });

  test("a path inside a worktree resolves to the same id as the project itself", async () => {
    db.run(`INSERT INTO projects (id, path) VALUES ('p1', '/proj/a')`);
    db.run(`INSERT INTO worktrees (id, project_id, abs_path) VALUES ('w1', 'p1', '/worktrees/a-feature')`);
    await post({ path: "/proj/a", limit: 15, unit: "points" });
    expect(await (await get("/worktrees/a-feature"))!.json()).toMatchObject({ limit: 15 });
  });
});

describe("POST /api/projects/:id/quota/extend", () => {
  const extend = (id: string, body: unknown) => send(`/api/projects/${id}/quota/extend`, body);

  test("writes the new share as the project's limit in percent", async () => {
    await post({ path: "/proj/a", limit: 5, unit: "points" });
    db.run(`INSERT INTO projects (id, path) VALUES ('p9', '/proj/b')`);
    const res = await extend("p9", { pct: 40 });
    expect(await res!.json()).toMatchObject({ unit: "pct", value: 40, chosen: true });
  });

  test("with no number it lengthens by one step, and a nonsense share is refused", async () => {
    await extend("p9", { pct: 20 });
    expect(await (await extend("p9", {}))!.json()).toMatchObject({ unit: "pct", value: 30 });
    expect((await extend("p9", { pct: 250 }))!.status).toBe(400);
  });
});
