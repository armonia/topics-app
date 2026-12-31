/**
 * A tab closed by the server stays closed, and one opened again stays open.
 *
 * The server writes the row, the client's own reducer reads it: the two halves
 * were right on their own and wrong together, twice (28/12). So nothing here is
 * a hand-made marker, except the ones an older build left behind.
 *
 * @covers TAB-SYNC-04
 */
import { Database } from "bun:sqlite";
import { mkdirSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "bun:test";
import { paneReducer } from "../../client/src/state/pane/reducers/panes";
import type { PaneState } from "../../client/src/state/pane/types";
import { canonicalPaneSnapshot } from "../../scripts/lib/db/canonical-pane-state";
import { datePaneCloses } from "../../scripts/lib/db/pane-close-marks";
import { relocateIntoProject } from "../../server/lib/relocate-pane";
import { purgeTopicFromUiState, restoreTopicInUiState } from "../../server/routes/topics-ui-state";
import { createUiStateRouter, dropVanishedProjectPanes } from "../../server/routes/ui-state";
import type { AppContext } from "../../server/types";

const STORE = "pane-store-v2";
const CHAT = "11111111-2222-4333-8444-555555555555";
interface Snapshot {
  panes?: Record<string, unknown>;
  groups?: Record<string, unknown>;
  tombstones?: Record<string, number>;
  tombstoneSeqs?: Record<string, number>;
  lastSeq?: number;
  server_seq?: number;
}

function database(value: Snapshot, seq: number): Database {
  const db = new Database(":memory:");
  db.run(
    `CREATE TABLE ui_state (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      payload_version INTEGER NOT NULL DEFAULT 1, server_seq INTEGER NOT NULL DEFAULT 0)`,
  );
  db.run("CREATE TABLE topics (id TEXT PRIMARY KEY, archived INTEGER NOT NULL DEFAULT 0)");
  db.run("INSERT INTO ui_state (key, value, server_seq) VALUES (?, ?, ?)", [STORE, JSON.stringify(value), seq]);
  return db;
}

function stored(db: Database): Snapshot & { server_seq: number } {
  const row = db.query("SELECT value, server_seq FROM ui_state WHERE key = ?").get(STORE) as { value: string; server_seq: number };
  return { ...(JSON.parse(row.value) as Snapshot), server_seq: row.server_seq };
}

const pane = (id: string, openedSeq: number, extra: object = {}) => ({ id, type: "chat", title: id, stableKey: id, openedAt: 1, openedSeq, ...extra });
const group = (...paneIds: string[]) => ({ "group:default": { id: "group:default", paneIds, splitRatio: 0.5, splitAxis: "horizontal" } });

/** A window that holds `id` open since `openedSeq` and has seen the row up to `seen`. */
function windowWith(id: string, openedSeq: number, seen: number, extra: object = {}): PaneState {
  return {
    panes: { [id]: pane(id, openedSeq, extra) },
    groups: group(id),
    groupOrder: ["group:default"],
    closedStack: [],
    tombstones: {},
    spaces: {},
    activeSpaceId: "default",
    focusedPaneId: id,
    lastSeq: Math.max(openedSeq, seen),
    lastServerSeq: seen,
  } as unknown as PaneState;
}

/** The window after it reads the row. The reducer works in place. */
function hydrate(state: PaneState, snapshot: Snapshot): PaneState {
  paneReducer(state, { type: "HYDRATE_FROM_SNAPSHOT", payload: { snapshot } } as Parameters<typeof paneReducer>[1]);
  expect(state.lastServerSeq).toBe(snapshot.server_seq ?? 0); // the row was taken, not dropped
  return state;
}

const silent = () => {};
const openChat = (marks: Snapshot = {}): Snapshot => ({ panes: { [CHAT]: pane(CHAT, 50) }, groups: group(CHAT), lastSeq: 60, ...marks });
/** What an earlier close, since undone, left in the row. */
const oldSeq: Snapshot = { tombstones: {}, tombstoneSeqs: { [CHAT]: 10 } };

describe("a close written by the server", () => {
  it("beats a tab opened before it, even when an older close left its seq behind", () => {
    const db = database(openChat(oldSeq), 60);
    purgeTopicFromUiState(db, silent, CHAT);
    expect(hydrate(windowWith(CHAT, 50, 60), stored(db)).panes[CHAT]).toBeUndefined();
  });

  it("loses to a tab opened again after it, also when another write follows", () => {
    const db = database(openChat(), 60);
    purgeTopicFromUiState(db, silent, CHAT);
    const closedAt = stored(db).server_seq;
    // Unrelated write: the row moves on, the close must not move with it.
    db.run("UPDATE ui_state SET server_seq = ? WHERE key = ?", [closedAt + 20, STORE]);
    const after = hydrate(windowWith(CHAT, closedAt + 5, closedAt), stored(db));
    expect(after.panes[CHAT]).toBeDefined();
    expect(after.tombstones[CHAT]).toBeUndefined();
  });

  it("leaves nothing behind when the chat is taken out of the archive", () => {
    const db = database(openChat(), 60);
    purgeTopicFromUiState(db, silent, CHAT);
    expect(stored(db).tombstoneSeqs?.[CHAT]).toBe(61);
    restoreTopicInUiState(db, silent, CHAT);
    expect(stored(db).tombstones?.[CHAT]).toBeUndefined();
    expect(stored(db).tombstoneSeqs?.[CHAT]).toBeUndefined();
  });

  it("has its seq when a tab moves into a project", () => {
    const db = database(openChat(oldSeq), 60);
    relocateIntoProject(db, silent, { chatTopicIds: [CHAT] }, "/tmp/project");
    expect(hydrate(windowWith(CHAT, 50, 60), stored(db)).panes[CHAT]).toBeUndefined();
  });
});

describe("a project reached through two paths", () => {
  it("the old path stays closed though it was closed once before", () => {
    const raw = "/w/link";
    const rawId = "project:" + encodeURIComponent(raw);
    const project = { type: "project", projectPath: raw };
    const row = { panes: { [rawId]: pane(rawId, 50, project) }, groups: group(rawId), tombstones: { [rawId]: 1 }, tombstoneSeqs: { [rawId]: 10 }, lastSeq: 60 };
    const served = canonicalPaneSnapshot(row, (p) => (p === raw ? "/w/real" : p)).value as Snapshot;
    const after = hydrate(windowWith(rawId, 50, 60, project), { ...served, server_seq: 61 });
    expect(after.panes[rawId]).toBeUndefined();
    expect(row.tombstones[rawId]).toBe(1); // the caller's maps are not touched
  });

  it("a write that only remembers the old path does not close it again", () => {
    const real = join(homedir(), `zz-close-order-${process.pid}`);
    const link = `${real}-link`;
    mkdirSync(real, { recursive: true });
    symlinkSync(real, link);
    try {
      const linkId = "project:" + encodeURIComponent(link);
      const realId = "project:" + encodeURIComponent(realpathSync(real));
      const base = (...tabs: string[]): Snapshot => ({
        panes: { [realId]: pane(realId, 5) }, groups: group(realId, ...tabs), tombstones: { [linkId]: 5 }, tombstoneSeqs: { [linkId]: 10 },
      });
      const quiet = dropVanishedProjectPanes(base(), STORE) as Snapshot;
      expect([quiet.tombstones?.[linkId], quiet.tombstoneSeqs?.[linkId]]).toEqual([5, 10]);
      const reopened = dropVanishedProjectPanes(base(linkId), STORE) as Snapshot;
      expect(reopened.tombstones?.[linkId]).toBeGreaterThan(5);
      expect(reopened.tombstoneSeqs?.[linkId]).toBeUndefined(); // dated when the row is written
    } finally {
      rmSync(link, { force: true });
      rmSync(real, { recursive: true, force: true });
    }
  });
});

describe("a close sent by an old client, without a seq", () => {
  interface Frame { value?: Snapshot; entries?: Record<string, { data: Snapshot }> }

  async function send(path: string, body: unknown): Promise<Snapshot> {
    const db = database({}, 60);
    const frames: Frame[] = [];
    const ctx = {
      db,
      json: (data: unknown, status = 200) => Response.json(data, { status }),
      broadcastToAll: (frame: Frame) => { frames.push(frame); },
    } as unknown as AppContext;
    const url = new URL(`http://localhost${path}`);
    const res = await createUiStateRouter(ctx)(new Request(url, { method: "PUT", body: JSON.stringify(body) }), url, url.pathname, "PUT");
    expect(res?.status).toBe(200);
    const sent = frames[0].value ?? frames[0].entries?.[STORE].data;
    expect(sent?.tombstoneSeqs).toEqual(stored(db).tombstoneSeqs); // windows get what was stored
    return stored(db);
  }
  const closed: Snapshot = { panes: {}, groups: {}, tombstones: { [CHAT]: 5, "terminal:a": 6 }, tombstoneSeqs: { "terminal:a": 7 }, lastSeq: 3 };

  it("is stored with one by the single write", async () => {
    expect((await send(`/api/ui-state/${STORE}`, closed)).tombstoneSeqs).toEqual({ [CHAT]: 61, "terminal:a": 7 });
  });

  it("is stored with one by the bulk write", async () => {
    expect((await send("/api/ui-state", { [STORE]: closed })).tombstoneSeqs).toEqual({ [CHAT]: 61, "terminal:a": 7 });
  });

  it("a value with no close is left as it is", () => {
    const value = { panes: {} };
    expect(datePaneCloses(value, 9)).toBe(false);
    expect(value).toEqual({ panes: {} });
  });
});
