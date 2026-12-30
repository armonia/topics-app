/**
 * The channels under the projects the asker sees, and the reading of one.
 *
 * @covers CHANNEL-ROW-01
 * @covers CHANNEL-ROW-02
 */
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChannelHealth } from "../services/channel-feed";
import { healthOf } from "../services/channel-health";
import { createAgentChannelsRouter } from "./agent-channels";

let dir: string;
let path: string;
let health: ChannelHealth | null;
let projects: Array<{ path: string; channelChats: string[]; orgId?: string | null }>;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "channel-column-"));
  path = join(dir, "c.sqlite");
  health = { ok: true, text: "ok" };
  projects = [{ path: "/w/site", channelChats: ["7", "9"] }, { path: "/w/none", channelChats: [] }];
  const db = new Database(path);
  db.run("CREATE TABLE turns (id INTEGER PRIMARY KEY, channel TEXT, chat TEXT, thread TEXT, chat_type TEXT, text TEXT, status TEXT, created INTEGER, meta TEXT)");
  db.run(`INSERT INTO turns VALUES (1, 'discord', '7', '', 'group', 'ciao', 'pending', 5000, '{"chat_title":"#lancio","sender_name":"Marta","agent":"ada"}')`);
  db.close();
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const router = () => {
  const ctx = {
    json: (body: unknown, status = 200) => new Response(JSON.stringify(body), { status }),
    db: new Database(":memory:"), requestIdentity: () => null, projectStore: { list: () => projects },
  };
  return createAgentChannelsRouter(ctx as never, () => path, { health: async () => health, agentName: (id) => id.toUpperCase() });
};
/** `served`: the same server asked twice, with what it remembers. A new one otherwise. */
async function get(route: string, served = router()) {
  const url = new URL(`http://x/api/agent-channels/${route}`);
  const res = (await served(new Request(url), url, url.pathname, "GET"))!;
  return { status: res.status, body: await res.json() };
}

test("a row per linked channel, with who is answering; one nobody wrote in is there too", async () => {
  const { body } = await get("column");
  expect(body.rows).toEqual([
    { projectPath: "/w/site", chat: "7", service: "discord", name: "#lancio", last: 5000, state: "working", arrivals: [5000], down: false, why: null },
    { projectPath: "/w/site", chat: "9", service: "", name: null, last: 0, state: null, arrivals: [], down: false, why: null },
  ]);
});

test("a channel nobody had written in has its name at the next reading, not a minute later", async () => {
  const served = router();
  const names = async () => (await get("column", served)).body.rows.map((r: { name: string | null }) => r.name);
  expect(await names()).toEqual(["#lancio", null]);
  const db = new Database(path);
  db.run(`INSERT INTO turns VALUES (2, 'discord', '9', '', 'group', 'eccoci', 'done', 6000, '{"chat_title":"#clienti"}')`);
  db.close();
  expect(await names()).toEqual(["#lancio", "#clienti"]);
});

test("no channel under any project: nothing, and the service is not even asked", async () => {
  projects = [{ path: "/w/none", channelChats: [] }];
  health = null;
  expect((await get("column")).body).toEqual({ rows: [] });
});

test("a notice that is no dropped link leaves the rows up", async () => {
  health = healthOf({ stdout: "⚠️ Canali: 1 lavori senza esito", stderr: "", exitCode: 1, timedOut: false, spawnFailed: false });
  expect((await get("column")).body.rows.map((r: { down: boolean; why: string | null }) => [r.down, r.why])).toEqual([[false, null], [false, null]]);
});

test("the service down, or its file gone: the rows stay and say so", async () => {
  health = { ok: false, text: "⚠ Discord scollegato da 2 ore" };
  expect((await get("column")).body.rows[0]).toMatchObject({ chat: "7", down: true, why: "Discord scollegato da 2 ore", state: null });
  path = join(dir, "gone.sqlite"); health = null;
  expect((await get("column")).body.rows.map((r: { down: boolean; why: string | null }) => [r.down, r.why])).toEqual([[true, null], [true, null]]);
});

test("the reading says who is answering by name", async () => {
  const { body } = await get("conversation?chat=7");
  expect(body.answering).toBe("ADA");
  expect(body.lines.map((l: { who: string; text: string }) => [l.who, l.text])).toEqual([["Marta", "ciao"]]);
});

test("a file that cannot be read is an error, not an empty channel", async () => {
  path = join(dir, "gone.sqlite");
  expect((await get("conversation?chat=7")).status).toBe(503);
});

test("a message changes the next answer: the shared reading is never an old one", async () => {
  expect((await get("column")).body.rows[0].last).toBe(5000);
  const db = new Database(path);
  db.run(`INSERT INTO turns VALUES (2, 'discord', '7', '', 'group', 'ancora', 'done', 9000, '{}')`);
  db.close();
  expect((await get("column")).body.rows[0].last).toBe(9000);
});
