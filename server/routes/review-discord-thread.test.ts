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

process.env.JARVIS_CHANNELS_DB = "/nonexistent/channels.sqlite";

const dir = mkdtempSync(join(tmpdir(), "review-thread-"));
const log = join(dir, "calls.log");
const bridge = join(dir, "bridge.sh");
writeFileSync(bridge, `#!/bin/sh\nprintf '%s\\n' "$*" >> "${log}"\n`, { mode: 0o755 });
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const settle = () => new Promise((r) => setTimeout(r, 250));

describe("review opens a Discord thread", () => {
  let db: Database;
  let router: ReturnType<typeof createTasksRouter>;
  beforeEach(() => {
    db = freshDb();
    db.run("ALTER TABLE topics ADD COLUMN slug TEXT");
    db.run("ALTER TABLE topics ADD COLUMN created_at TEXT");
    db.run("ALTER TABLE topics ADD COLUMN updated_at TEXT");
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
    const linked = await (await call(router, "GET", `/api/boards/pX/tasks`))!.json();
    const card = (Array.isArray(linked) ? linked : linked.tasks).find((t: { id: string }) => t.id === task.id);
    expect(card.channel?.kind).toBe("discord");
    const calls = readFileSync(log, "utf-8").trim().split("\n");
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain("100000000000000001");
    expect(calls[0]).toContain(`:${task.id.slice(0, 8)}|Scelta versione`);

    await call(router, "PATCH", `/api/boards/pX/tasks/${task.id}`, { status: "in_progress" });
    await toReview(task.id);
    await settle();
    expect(readFileSync(log, "utf-8").trim().split("\n")).toHaveLength(1);
  });
});
