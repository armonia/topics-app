/**
 * The channel titles behind the Agents view's names.
 *
 * @covers TOPIC-02
 */
import { describe, test, expect } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { readChannelTitles } from "./agent-channels";

describe("readChannelTitles", () => {
  test("the last non-empty title per chat; a missing file is an empty map", () => {
    const dir = mkdtempSync(join(tmpdir(), "agent-channels-"));
    try {
      const path = join(dir, "c.sqlite");
      const db = new Database(path);
      db.run("CREATE TABLE turns (id INTEGER PRIMARY KEY, chat TEXT, meta TEXT)");
      db.run(`INSERT INTO turns (chat, meta) VALUES ('1', '{"chat_title":"#old"}'), ('1', '{"chat_title":"#new"}'), ('1', '{"chat_title":""}'), ('2', '{}')`);
      db.close();
      expect(readChannelTitles(path)).toEqual({ "1": "#new" });
      expect(readChannelTitles(join(dir, "none.sqlite"))).toEqual({});
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("one chat, a bare turn and two threads give three distinct titles", () => {
    const dir = mkdtempSync(join(tmpdir(), "agent-channels-"));
    try {
      const path = join(dir, "c.sqlite");
      const db = new Database(path);
      db.run("CREATE TABLE turns (id INTEGER PRIMARY KEY, chat TEXT, thread TEXT, meta TEXT)");
      db.run(`INSERT INTO turns (chat, thread, meta) VALUES
        ('9', NULL, '{"chat_title":"#main"}'),
        ('9', 't1', '{"chat_title":"#main > one"}'),
        ('9', 't2', '{"chat_title":"#main > two"}')`);
      db.close();
      const titles = readChannelTitles(path);
      expect(titles["9:t1"]).toBe("#main › main > one");
      expect(titles["9:t2"]).toBe("#main › main > two");
      expect(new Set([titles["9"], titles["9:t1"], titles["9:t2"]]).size).toBe(3);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("readChannelTitles, threads", () => {
  test("a thread names its channel, and a thread the bridge opened has a title before any turn", () => {
    const dir = mkdtempSync(join(tmpdir(), "agent-channels-"));
    try {
      const path = join(dir, "c.sqlite");
      const db = new Database(path);
      db.run("CREATE TABLE turns (id INTEGER PRIMARY KEY, chat TEXT, thread TEXT, meta TEXT)");
      db.run("CREATE TABLE threads (marker TEXT, channel TEXT, chat TEXT, thread TEXT, title TEXT, link TEXT, card TEXT)");
      db.run(`INSERT INTO turns (chat, thread, meta) VALUES ('9', NULL, '{"chat_title":"#pm-jarvis"}'), ('9', 't1', '{"chat_title":"#Migrazione siti"}')`);
      db.run(`INSERT INTO threads (chat, thread, title) VALUES ('9', 't2', 'Fatture del mese')`);
      db.close();
      const titles = readChannelTitles(path);
      expect(titles["9:t1"]).toBe("#pm-jarvis › Migrazione siti");
      expect(titles["9:t2"]).toBe("#pm-jarvis › Fatture del mese");
      expect(titles["9"]).toBe("#pm-jarvis");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("readCardThreads", () => {
  test("the threads opened for a card, by full id or by its prefix", async () => {
    const { readCardThreads } = await import("./agent-channels");
    const dir = mkdtempSync(join(tmpdir(), "agent-channels-"));
    try {
      const path = join(dir, "c.sqlite");
      const db = new Database(path);
      db.run("CREATE TABLE threads (marker TEXT, channel TEXT, chat TEXT, thread TEXT, title TEXT, link TEXT, card TEXT, created INTEGER)");
      db.run(`INSERT INTO threads (chat, thread, title, link, card, created) VALUES ('9', 't1', 'Prova', 'https://discord.com/channels/g/t1', '97e3951f', 1), ('9', 't2', 'Altro', 'l2', NULL, 2)`);
      db.close();
      expect(readCardThreads(path, "97e3951f-e0fe-4014-92c8-d26a74743eea").map((t) => t.link)).toEqual(["https://discord.com/channels/g/t1"]);
      expect(readCardThreads(path, "zzz")).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("createAgentChannelsRouter", () => {
  /** @covers AGENTS-NAV-01 */
  test("GET /api/agent-channels/places answers with the chat->server map, keyed by raw id", async () => {
    const { createAgentChannelsRouter } = await import("./agent-channels");
    const dir = mkdtempSync(join(tmpdir(), "agent-channels-"));
    try {
      const path = join(dir, "c.sqlite");
      const db = new Database(path);
      db.run("CREATE TABLE turns (id INTEGER PRIMARY KEY, chat TEXT, thread TEXT, meta TEXT)");
      db.run(`INSERT INTO turns (chat, meta) VALUES ('c1', '{"chat_title":"#zeno","guild_title":"Armonia"}')`);
      db.close();
      const ctx = { json: (body: unknown, status = 200) => new Response(JSON.stringify(body), { status }) };
      const router = createAgentChannelsRouter(ctx, () => path);
      const res = await router(new Request("http://x/api/agent-channels/places"), new URL("http://x/api/agent-channels/places"), "/api/agent-channels/places", "GET");
      expect(await res!.json()).toEqual({ places: { c1: { server: "Armonia" } } });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("readChannelMessages", () => {
  test("the latest messages of one chat, oldest first; other chats and a missing file give nothing", async () => {
    const { readChannelMessages } = await import("../services/agent-activity");
    const dir = mkdtempSync(join(tmpdir(), "agent-channels-"));
    try {
      const path = join(dir, "c.sqlite");
      const db = new Database(path);
      db.run("CREATE TABLE turns (id INTEGER PRIMARY KEY, chat TEXT, thread TEXT, text TEXT, status TEXT, created INTEGER, meta TEXT)");
      db.run(`INSERT INTO turns (chat, thread, text, status, created, meta) VALUES
        ('1', '', 'first', 'done', 1, '{"sender_name":"Ann"}'), ('2', '', 'other', 'done', 2, '{}'),
        ('1', 't', 'second', 'pending', 3, '{}')`);
      db.close();
      const msgs = readChannelMessages(path, "1");
      expect(msgs.map((m) => m.text)).toEqual(["first", "second"]);
      expect(msgs[0].sender).toBe("Ann");
      expect(msgs[1]).toMatchObject({ thread: "t", state: "working" });
      expect(readChannelMessages(path, "1", 1).map((m) => m.text)).toEqual(["second"]);
      expect(readChannelMessages(join(dir, "none.sqlite"), "1")).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
