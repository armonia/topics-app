/**
 * A card entering review with a real question and no channel opens a Discord
 * thread in its project's channel and gets the Discord chip; a second pass
 * into review opens nothing more (card 1cabbf2f).
 * @covers KANBAN-05
 */
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTasksRouter } from "./tasks";
import { call, freshDb, makeCtx } from "./tasks-test-support";

const dir = mkdtempSync(join(tmpdir(), "review-thread-"));
process.env.JARVIS_CHANNELS_DB = join(dir, "channels.sqlite");
const channelKey = "topic:abcd1234";
writeFileSync(join(dir, "topics.json"), JSON.stringify({ "discord:100000000000000001:": { sessionKey: channelKey } }));
const log = join(dir, "calls.log");
const bridge = join(dir, "bridge.sh");
writeFileSync(bridge, `#!/bin/sh\nprintf '%s\\n' "$*" >> "${log}"\n`, { mode: 0o755 });
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const settle = () => new Promise((r) => setTimeout(r, 1500));

describe("review opens a Discord thread", () => {
  let db: Database;
  let router: ReturnType<typeof createTasksRouter>;
  beforeEach(() => {
    db = freshDb();
    db.run("INSERT INTO topics (id, name, session_key, provider, icon) VALUES ('abcd1234-0000', '#channel', ?, 'codex', 'Discord')", [channelKey]);
    if (existsSync(log)) rmSync(log);
    process.env.TOPICS_REVIEW_THREAD_COMMAND = bridge;
    process.env.TOPICS_REVIEW_THREAD_CHANNELS = JSON.stringify({ pX: "100000000000000001" });
    router = createTasksRouter(makeCtx(db, []));
  });

  async function toReview(id: string) {
    return call(router, "PATCH", `/api/boards/pX/tasks/${id}`, { status: "review", humanAsk: "Quale versione? Consigliata: la A." });
  }

  test("first review opens one thread and links the card; the second pass opens none", async () => {
    const task = await (await call(router, "POST", "/api/boards/pX/tasks", { text: "Scelta versione", kind: "product" }))!.json();
    const first = (await toReview(task.id))!;
    expect(first.status).toBeLessThan(300);
    await settle();
    const card = (await (await call(router, "GET", `/api/boards/pX/tasks/${task.id}`))!.json()).task;
    expect(card.channel?.kind).toBe("discord");
    expect(card.channel?.topicId).toBe("abcd1234-0000");
    const calls = readFileSync(log, "utf-8").trim().split("\n");
    expect(calls).toHaveLength(1);
    expect(calls[0]).toStartWith("send-to discord 100000000000000001 --thread nuovo:");
    expect(calls[0]).toContain(`:${task.id}|Scelta versione`);
    expect(calls[0]).not.toContain("--image");

    await call(router, "PATCH", `/api/boards/pX/tasks/${task.id}`, { status: "in_progress" });
    await toReview(task.id);
    await settle();
    expect(readFileSync(log, "utf-8").trim().split("\n")).toHaveLength(1);
  });
});
