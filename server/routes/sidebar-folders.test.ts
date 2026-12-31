/**
 * Who reads and writes a folder: the rule of a project. A private folder gives
 * no name, no row and no write to anyone else.
 *
 * @covers TOPIC-FOLDER-03
 */
import { Database } from "bun:sqlite";
import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runMigrations } from "../../scripts/lib/db/db";
import { createProjectStore } from "../services/project-store";
import type { AppContext } from "../types";
import { createSidebarFoldersRouter } from "./sidebar-folders";

const root = mkdtempSync(join(tmpdir(), "folders-routes-"));
let db: Database;
let route: ReturnType<typeof createSidebarFoldersRouter>;

beforeAll(() => {
  const quiet = spyOn(console, "log").mockImplementation(() => {});
  db = new Database(join(root, "topics.db"));
  runMigrations(db, join(import.meta.dir, "../.."));
  quiet.mockRestore();
  db.run("PRAGMA foreign_keys = OFF");
  db.run("PRAGMA ignore_check_constraints = ON");
  for (const person of ["me", "other"]) {
    db.run("INSERT INTO people (id, display_name, created_at, updated_at) VALUES (?, ?, 1, 1)", [person, person]);
    db.run("INSERT INTO devices (id, name, token_hash, created_at, person_id) VALUES (?, ?, ?, 1, ?)", [`device-${person}`, person, person, person]);
    // Both own the installation: a private folder is still only its owner's.
    db.run("INSERT INTO installation_owners (person_id, is_default, added_at) VALUES (?, 0, 1)", [person]);
  }
  const folder = (id: string, name: string, incognito: number, parent: string | null = null) =>
    db.run(
      "INSERT INTO sidebar_folders (id, name, parent_id, owner_person_id, incognito, created_at, updated_at) VALUES (?, ?, ?, 'me', ?, 'now', 'now')",
      [id, name, parent, incognito],
    );
  folder("open", "Open", 0);
  folder("secret", "Secret", 1);
  folder("inside", "Inside the secret", 0, "secret");
  db.run("INSERT INTO sidebar_folder_items (item_key, folder_id, position) VALUES ('project:/nowhere/x', 'secret', 0)");
  route = createSidebarFoldersRouter({
    db,
    projectStore: createProjectStore(db),
    json: (body: unknown, status = 200) => Response.json(body, { status }),
    errorResponse: (status: number, error: string) => Response.json({ error }, { status }),
    readJSON: (req: Request) => req.json(),
    matchRoute: (pathname: string) => {
      const id = /^\/api\/sidebar-folders\/([^/]+)$/.exec(pathname)?.[1];
      return id ? { id } : null;
    },
    broadcastToAll: () => {},
    requestIdentity: (req: Request) => ({ deviceId: req.headers.get("x-device") }),
  } as unknown as AppContext);
});

afterAll(() => {
  db.close();
  rmSync(root, { recursive: true, force: true });
});

async function call(person: string, method: string, path: string, body?: unknown) {
  const req = new Request(`http://x${path}`, { method, headers: { "x-device": `device-${person}` }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const res = (await route(req, new URL(req.url), path, method))!;
  return { status: res.status, body: (await res.json()) as { folders?: { name: string }[]; items?: unknown[]; folderId?: string } };
}

const names = async (person: string) => (await call(person, "GET", "/api/sidebar-folders")).body.folders!.map((f) => f.name).sort();

test("a private folder and what is inside it are read by its owner only", async () => {
  expect(await names("me")).toEqual(["Inside the secret", "Open", "Secret"]);
  expect(await names("other")).toEqual(["Open"]);
  expect((await call("other", "GET", "/api/sidebar-folders")).body.items).toEqual([]);
});

test("for anyone else a private folder takes no write", async () => {
  for (const [method, path, body] of [
    ["PATCH", "/api/sidebar-folders/secret", { name: "Mine now" }],
    ["DELETE", "/api/sidebar-folders/inside", undefined],
    ["POST", "/api/sidebar-folders", { name: "New", parentId: "secret" }],
    ["POST", "/api/sidebar-folders/move", { ref: { folder: "open" }, folderId: "secret" }],
    ["POST", "/api/sidebar-folders/move", { ref: { folder: "secret" }, folderId: null }],
  ] as const) {
    expect((await call("other", method, path, body)).status).toBe(404);
  }
  expect(await names("me")).toEqual(["Inside the secret", "Open", "Secret"]);
});

test("a folder made inside a private one is private, wherever it moves", async () => {
  const made = await call("me", "POST", "/api/sidebar-folders", { name: "Born private", parentId: "secret" });
  expect(made.status).toBe(201);
  await call("me", "POST", "/api/sidebar-folders/move", { ref: { folder: made.body.folderId }, folderId: null });
  expect(await names("other")).toEqual(["Open"]);
});
