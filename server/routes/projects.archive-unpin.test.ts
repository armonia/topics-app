/**
 * Archiving or deleting a project drops its sidebar pin (card 51cb029a): the
 * sidebar seeds a row for every `project:<path>` pin, so a pinned project kept
 * showing after it was archived.
 *
 * @covers PROJECT-15
 */
import { INTERFACE_MARK } from "../lib/person-signature-test-support";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import type { AppContext } from "../types";
import { createProjectsRouter } from "./projects";
import { PROJECT_LINKS_DDL } from "../db/test-schema";
import { createProjectStore } from "../services/project-store";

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
let frames: Array<{ type: string; key?: string }>;
let ids: { gone: string; kept: string };

function call(method: string, path: string, body?: unknown, headers: Record<string, string> = INTERFACE_MARK) {
  const url = new URL(`http://x${path}`);
  const init: RequestInit = body === undefined ? { method } : { method, headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) };
  return router(new Request(url, init), url, path, method);
}

function pinned(): string[] {
  const row = db.query("SELECT value FROM ui_state WHERE key = 'sidebar-state'").get() as { value: string };
  return JSON.parse(row.value).pinnedItems;
}

beforeEach(() => {
  db = new Database(":memory:");
  db.run(`CREATE TABLE projects (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, slug TEXT NOT NULL UNIQUE, path TEXT NOT NULL,
    color TEXT, icon TEXT, archived INTEGER NOT NULL DEFAULT 0, listed INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
    org_id TEXT, owner_person_id TEXT, incognito INTEGER NOT NULL DEFAULT 0, parent_id TEXT, merge_mode TEXT NOT NULL DEFAULT 'accorpa', publish_mode TEXT NOT NULL DEFAULT 'github', channel_chat TEXT, permission_policy TEXT, permission_rules TEXT
  )`);
  db.run("CREATE TABLE worktrees (id TEXT PRIMARY KEY, project_id TEXT)");
  db.exec(PROJECT_LINKS_DDL);
  db.run(`CREATE TABLE ui_state (key TEXT PRIMARY KEY, value TEXT NOT NULL, payload_version INTEGER, server_seq INTEGER, updated_at TEXT)`);
  const projectStore = createProjectStore(db);
  ids = {
    gone: projectStore.create({ name: "cloud-sim", slug: "cloud-sim", path: "/w/cloud-sim" }).id,
    kept: projectStore.create({ name: "shop", slug: "shop", path: "/w/shop" }).id,
  };
  const sidebar = { pinnedItems: ["terminal:t1", "project:/w/cloud-sim", "project:/w/shop"], showArchived: false };
  db.run("INSERT INTO ui_state VALUES ('sidebar-state', ?, 2, 7, datetime('now'))", [JSON.stringify(sidebar)]);
  frames = [];
  const ctx = {
    db,
    projectStore,
    json: (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } }),
    readJSON: (req: Request) => req.json().catch(() => null),
    matchRoute,
    errorResponse: (status: number, error: string) => new Response(JSON.stringify({ error }), { status, headers: { "Content-Type": "application/json" } }),
    broadcastToAll: (msg: { type: string; key?: string }) => { frames.push(msg); },
    broadcastProject: () => {},
    broadcastToProjectViewers: () => {},
  } as unknown as AppContext;
  router = createProjectsRouter(ctx) as typeof router;
});

afterEach(() => { db.close(); });

describe("archived or deleted project leaves the pinned sidebar", () => {
  test("POST /api/projects/:id/archive drops only that project's pin and broadcasts it", async () => {
    const res = await call("POST", `/api/projects/${ids.gone}/archive`);
    expect(res!.status).toBe(200);
    expect(pinned()).toEqual(["terminal:t1", "project:/w/shop"]);
    expect(frames).toContainEqual(expect.objectContaining({ type: "ui-state:updated", key: "sidebar-state" }));
    const seq = db.query("SELECT server_seq FROM ui_state WHERE key = 'sidebar-state'").get() as { server_seq: number };
    expect(seq.server_seq).toBeGreaterThan(7);
  });

  test("DELETE /api/projects/:id drops its pin too", async () => {
    const res = await call("DELETE", `/api/projects/${ids.gone}`);
    expect(res!.status).toBe(200);
    expect(pinned()).toEqual(["terminal:t1", "project:/w/shop"]);
  });

  test("archiving a project that is not pinned leaves the pins untouched", async () => {
    await call("POST", `/api/projects/${ids.gone}/archive`);
    frames = [];
    await call("POST", `/api/projects/${ids.kept}/restore`);
    await call("POST", `/api/projects/${ids.gone}/restore`);
    await call("POST", `/api/projects/${ids.gone}/archive`);
    expect(pinned()).toEqual(["terminal:t1", "project:/w/shop"]);
    expect(frames.filter((f) => f.type === "ui-state:updated")).toEqual([]);
  });
});

describe("project channel binding", () => {
  /** @covers PROJECT-CHANNEL-01 */
  test("an agent, or a request from outside the app, never chooses the channels", async () => {
    for (const headers of [{}, { ...INTERFACE_MARK, authorization: "Bearer daemon" }]) {
      expect((await call("PATCH", `/api/projects/${ids.kept}`, { channelChats: ["900"] }, headers))!.status).toBe(403);
    }
    expect(((await (await call("GET", `/api/projects/${ids.kept}`))!.json()) as { channelChats: string[] }).channelChats).toEqual([]);
  });

  /** @covers PROJECT-CHANNEL-01 */
  test("PATCH channelChats sets the project's channels, clears with an empty list, refuses anything else", async () => {
    const chatsOf = async (res: Response | null) => ((await res!.json()) as { channelChats: string[] }).channelChats;
    const ok = await call("PATCH", `/api/projects/${ids.kept}`, { channelChats: ["900", "901", "900"] });
    expect(ok!.status).toBe(200);
    expect(await chatsOf(ok)).toEqual(["900", "901"]);
    expect(await chatsOf(await call("PATCH", `/api/projects/${ids.kept}`, { channelChats: ["901"] }))).toEqual(["901"]);
    for (const bad of [["a b/../c"], "900", null]) expect((await call("PATCH", `/api/projects/${ids.kept}`, { channelChats: bad }))!.status).toBe(400);
    expect(await chatsOf(await call("GET", `/api/projects/${ids.kept}`))).toEqual(["901"]);
    expect(await chatsOf(await call("PATCH", `/api/projects/${ids.kept}`, { channelChats: [] }))).toEqual([]);
  });

  /** @covers PROJECT-CHANNEL-01 */
  test("a window from before the list is told so, never answered with a silent yes", async () => {
    await call("PATCH", `/api/projects/${ids.kept}`, { channelChats: ["900"] });
    for (const channelChat of ["901", null]) {
      const old = await call("PATCH", `/api/projects/${ids.kept}`, { channelChat });
      expect(old!.status).toBe(409);
      expect(((await old!.json()) as { error: string }).error).toContain("Reload");
    }
    expect(((await (await call("GET", `/api/projects/${ids.kept}`))!.json()) as { channelChats: string[] }).channelChats).toEqual(["900"]);
  });
});
