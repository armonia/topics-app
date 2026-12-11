/**
 * A window that still keeps an archived chat's browser tab in its local store
 * pushes it back on its next write. The write path drops it, so no old client
 * can bring the tab back; a live chat's tab is untouched.
 *
 * @covers TOPIC-PURGE-01
 */
import { describe, test, expect, beforeEach } from "bun:test";
import { Database } from "bun:sqlite";
import { createUiStateRouter } from "./ui-state";
import type { AppContext } from "../types";

const ARCHIVED = "26a6d0a2-1151-42a9-b393-cc90b5a49976";
const LIVE = "849698d9-4334-4ce8-86cd-bb46253e0301";
const browserPane = (id: string) => ({ id: `browser:${id}`, type: "browser", title: "t", url: "https://x" });

let db: Database;
let router: ReturnType<typeof createUiStateRouter>;

beforeEach(() => {
  db = new Database(":memory:");
  db.run(`CREATE TABLE ui_state (key TEXT PRIMARY KEY, value TEXT NOT NULL, payload_version INTEGER NOT NULL DEFAULT 2, server_seq INTEGER NOT NULL DEFAULT 0, updated_at TEXT)`);
  db.run("CREATE TABLE topics (id TEXT PRIMARY KEY, archived INTEGER)");
  db.run("INSERT INTO topics VALUES (?, 1), (?, 0)", [ARCHIVED, LIVE]);
  const ctx = {
    db,
    json: (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } }),
    broadcastToAll: () => {},
  } as unknown as AppContext;
  router = createUiStateRouter(ctx);
});

async function send(method: string, path: string, body: unknown) {
  const url = new URL(`http://x${path}`);
  const req = new Request(url, { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const res = await router(req, url, url.pathname, method);
  if (!res) throw new Error(`router did not handle ${method} ${path}`);
  expect(res.status).toBe(200);
}

const stored = (key: string) => JSON.parse((db.query("SELECT value FROM ui_state WHERE key = ?").get(key) as { value: string }).value);
const KEY = "topics-project-panes-abc";

describe("ui-state write drops an archived chat's browser tab", () => {
  test("single PUT of a project record: archived tab dropped, live tab kept", async () => {
    await send("PUT", `/api/ui-state/${KEY}`, { nonChatPanes: [browserPane(ARCHIVED), browserPane(LIVE)], openChatTopicIds: [] });
    expect(stored(KEY).nonChatPanes.map((p: { id: string }) => p.id)).toEqual([`browser:${LIVE}`]);
  });

  test("bulk PUT of pane-store-v2: archived tab dropped from panes and groups, live kept", async () => {
    const a = `browser:${ARCHIVED}`;
    const l = `browser:${LIVE}`;
    await send("PUT", "/api/ui-state", {
      "pane-store-v2": { panes: { [a]: browserPane(ARCHIVED), [l]: browserPane(LIVE) }, groups: { g: { id: "g", paneIds: [a, l] } }, closedStack: [] },
    });
    const v = stored("pane-store-v2");
    expect(Object.keys(v.panes)).toEqual([l]);
    expect(v.groups.g.paneIds).toEqual([l]);
  });
});
