/**
 * A card entering review with a question for a PERSON opens a Discord thread
 * in its project's channel, mentions the owner and links the card to the
 * THREAD's topic; technical questions open nothing and a card that already has
 * a thread writes there (cards 1cabbf2f, f8862a4f).
 * @covers KANBAN-REVIEW-THREAD-01
 */
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import type { Database as Db } from "bun:sqlite";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTasksRouter } from "./tasks";
import { call, freshDb, makeCtx } from "./tasks-test-support";

const dir = mkdtempSync(join(tmpdir(), "review-thread-"));
const channelsDb = join(dir, "channels.sqlite");
process.env.JARVIS_CHANNELS_DB = channelsDb;
const channelKey = "topic:abcd1234";
const threadKey = "topic:thread777";
writeFileSync(join(dir, "topics.json"), JSON.stringify({
  "discord:100000000000000001:": { sessionKey: channelKey },
  "discord:100000000000000001:900000000000000009": { sessionKey: threadKey },
}));
const log = join(dir, "calls.log");
const bridge = join(dir, "bridge.ts");
// A stand-in for the bridge: logs the call and, for a new thread, records it in the threads table.
writeFileSync(bridge, `
import { appendFileSync } from "node:fs";
import { Database } from "bun:sqlite";
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(log)}, args.join(" ").replace(/\\n/g, " / ") + "\\n");
const i = args.indexOf("--thread");
if (i >= 0) {
  const card = args[i + 1].split(":")[2].split("|")[0];
  const db = new Database(${JSON.stringify(channelsDb)});
  db.run("INSERT INTO threads (chat, thread, title, card) VALUES (?, '900000000000000009', 't', ?)", [args[2], card]);
}
`);
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const settle = () => new Promise((r) => setTimeout(r, 2500));
const calls = () => (existsSync(log) ? readFileSync(log, "utf-8").trim().split("\n").filter(Boolean) : []);

describe("review opens a Discord thread only for a person", () => {
  let db: Db;
  let router: ReturnType<typeof createTasksRouter>;
  beforeEach(() => {
    db = freshDb();
    db.run("INSERT INTO topics (id, name, session_key, provider, icon) VALUES ('abcd1234-0000', '#channel', ?, 'codex', 'Discord')", [channelKey]);
    db.run("INSERT INTO topics (id, name, session_key, provider, icon) VALUES ('thread777-0000', '#thread', ?, 'codex', 'Discord')", [threadKey]);
    if (existsSync(log)) rmSync(log);
    rmSync(channelsDb, { force: true });
    const bridgeDb = new Database(channelsDb);
    bridgeDb.run("CREATE TABLE threads (marker TEXT, channel TEXT, chat TEXT, thread TEXT, title TEXT, link TEXT, card TEXT)");
    bridgeDb.close();
    process.env.TOPICS_REVIEW_THREAD_COMMAND = `${process.execPath} ${bridge}`;
    process.env.TOPICS_REVIEW_THREAD_OWNER = "100000000000000002";
    process.env.TOPICS_REVIEW_THREAD_CARD_URL = "https://topics.example/#task={id}";
    process.env.TOPICS_REVIEW_THREAD_CHANNELS = JSON.stringify({ pX: "100000000000000001" });
    router = createTasksRouter(makeCtx(db, []));
  });

  async function newCard(text = "Scelta versione") {
    return (await (await call(router, "POST", "/api/boards/pX/tasks", { text, kind: "product" }))!.json()).id as string;
  }
  async function toReview(id: string, humanAsk: string, humanAskClass: string) {
    return call(router, "PATCH", `/api/boards/pX/tasks/${id}`, { status: "review", humanAsk, humanAskClass });
  }
  async function channelOf(id: string) {
    return (await (await call(router, "GET", `/api/boards/pX/tasks/${id}`))!.json()).task.channel;
  }

  test("a technical question opens nothing", async () => {
    const id = await newCard();
    expect((await toReview(id, "Premessa non vera su main: il file non esiste (HEAD 47a0144).", "technical"))!.status).toBeLessThan(300);
    await settle();
    expect(calls()).toHaveLength(0);
    expect((await channelOf(id))?.kind).not.toBe("discord");
  });

  test("a people question mentions the owner, carries no log lines and links the thread's topic", async () => {
    const id = await newCard();
    await toReview(id, "Posso scrivere a questa azienda?\nHEAD 47a0144 git show src/file.ts\nConsigliata: sì, con la firma Zeno.", "people");
    await settle();
    const made = calls();
    expect(made).toHaveLength(1);
    expect(made[0]).toStartWith("send-to discord 100000000000000001 --thread nuovo:");
    expect(made[0]).toContain("<@100000000000000002>");
    expect(made[0]).toContain("Consigliata: sì, con la firma Zeno.");
    expect(made[0]).toContain(`https://topics.example/#task=${id}`);
    expect(made[0]).not.toMatch(/47a0144|git show|HEAD/);
    expect((await channelOf(id))?.topicId).toBe("thread777-0000");
  });

  test("a card with a thread already writes there and opens no new one", async () => {
    const id = await newCard();
    const bridgeDb = new Database(channelsDb);
    bridgeDb.run("INSERT INTO threads (chat, thread, title, card) VALUES ('100000000000000001', '900000000000000009', 't', ?)", [id]);
    bridgeDb.close();
    await toReview(id, "Quale versione? Consigliata: la A.", "decision");
    await settle();
    const made = calls();
    expect(made).toHaveLength(1);
    expect(made[0]).toStartWith("send-to discord 900000000000000009 ");
    expect(made[0]).not.toContain("--thread");
    expect((await channelOf(id))?.topicId).toBe("thread777-0000");
  });
  test("a card of the same project with a live thread (last 72 h) shares it", async () => {
    const sibling = await newCard("Altra scheda");
    const id = await newCard();
    db.run("UPDATE tasks SET channel_topic_id = 'thread777-0000', updated_at = ? WHERE id = ?", [new Date().toISOString(), sibling]);
    const bridgeDb = new Database(channelsDb);
    bridgeDb.run("INSERT INTO threads (chat, thread, title, card) VALUES ('100000000000000001', '900000000000000009', 't', ?)", [sibling]);
    bridgeDb.close();
    await toReview(id, "Quale versione? Consigliata: la A.", "decision");
    await settle();
    const made = calls();
    expect(made).toHaveLength(1);
    expect(made[0]).toStartWith("send-to discord 900000000000000009 ");
    expect(made[0]).not.toContain("--thread");
  });
});
