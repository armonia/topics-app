/** @covers CHANNEL-ROW-02 */
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, rmSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openChannelsDb } from "./channels-db";
import { readChannelConversation, readChannelFacts } from "./channel-feed";

let dir: string;
let path: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "channels db-")); path = join(dir, "c.sqlite"); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function service(): Database {
  const db = new Database(path);
  db.run("PRAGMA journal_mode=WAL");
  db.run("CREATE TABLE turns (id INTEGER PRIMARY KEY, channel TEXT, chat TEXT, thread TEXT, chat_type TEXT, text TEXT, status TEXT, created INTEGER, meta TEXT)");
  db.run(`INSERT INTO turns VALUES (1, 'discord', '7', '', 'group', 'ciao', 'done', 5, '{"sender_name":"Marta"}')`);
  return db;
}

test("the service at work: its latest words are read", () => {
  const live = service();
  live.run(`INSERT INTO turns VALUES (2, 'discord', '7', '', 'group', 'ancora', 'done', 6, '{}')`);
  const db = openChannelsDb(path);
  expect(db.query("SELECT count(*) AS n FROM turns").get()).toEqual({ n: 2 });
  db.close(); live.close();
});

test("the service stopped, its side files gone: the channel is still read, and nothing is written beside it", () => {
  const live = service();
  live.run("PRAGMA wal_checkpoint(TRUNCATE)");
  live.close();
  for (const side of ["-wal", "-shm"]) if (existsSync(path + side)) unlinkSync(path + side);
  expect(readChannelFacts(path, ["7"])?.get("7")?.last).toBe(5);
  expect(readChannelConversation(path, "7")!.lines.map((l) => l.text)).toEqual(["ciao"]);
  expect(readdirSync(dir)).toEqual(["c.sqlite"]);
});
