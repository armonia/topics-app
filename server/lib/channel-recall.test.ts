/**
 * A question born in a channel comes back to that channel when its chat's turn
 * ends with an answer: once, with the thread, and owed again when the bridge
 * refuses. Real SQLite with the real migration, a fake bridge runner.
 * @covers CHAT-RECALL-01
 */
import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { createChannelRecall } from "./channel-recall";
import { announceTurnEnded, turnEndedListenerCount } from "./turn-ended";

const MIGRATIONS = join(import.meta.dir, "..", "db", "migrations");

function makeDb(): Database {
  const db = new Database(":memory:");
  db.run(`CREATE TABLE messages (id TEXT PRIMARY KEY, session_key TEXT, role TEXT, content TEXT, partial INTEGER DEFAULT 0, timestamp TEXT, sort_order INTEGER DEFAULT 0)`);
  const file = readdirSync(MIGRATIONS).find((f) => f.endsWith("-channel-recalls.sql"))!;
  db.run(readFileSync(join(MIGRATIONS, file), "utf-8"));
  return db;
}

let seq = 0;
function say(db: Database, sk: string, role: "user" | "assistant", content: string, at: Date, partial = 0): void {
  db.run(`INSERT INTO messages (id, session_key, role, content, partial, timestamp, sort_order) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [`m${++seq}`, sk, role, content, partial, at.toISOString(), seq]);
}

const unsubs: Array<() => void> = [];
afterEach(() => { for (const u of unsubs.splice(0)) u(); });

describe("channel recall", () => {
  test("the answer written after the question goes back to its channel and thread, once", async () => {
    const db = makeDb();
    const calls: string[][] = [];
    const recall = createChannelRecall({ db, command: ["bridge"], run: async (argv) => { calls.push(argv); return { code: 0 }; } });
    unsubs.push(recall.start());
    say(db, "topic:a", "assistant", "old answer", new Date(Date.now() - 60_000));
    expect(recall.register("topic:a", { platform: "discord", channel: "C1", thread: "T1" })).toBe(true);

    // Turn ends with nothing new written yet: still owed, nothing posted.
    announceTurnEnded("topic:a");
    await Bun.sleep(20);
    expect(calls).toEqual([]);

    say(db, "topic:a", "assistant", "the answer", new Date(Date.now() + 1000));
    announceTurnEnded("topic:a");
    await Bun.sleep(20);
    expect(calls).toEqual([["bridge", "send-to", "discord", "C1", "--thread", "T1", "the answer"]]);

    announceTurnEnded("topic:a");
    await Bun.sleep(20);
    expect(calls).toHaveLength(1);
  });

  test("a refused post stays owed to the next turn end", async () => {
    const db = makeDb();
    let code = 1;
    const calls: string[][] = [];
    const recall = createChannelRecall({ db, command: ["bridge"], log: () => {}, run: async (argv) => { calls.push(argv); return { code }; } });
    recall.register("topic:b", { platform: "whatsapp", channel: "W1" });
    say(db, "topic:b", "assistant", "hello", new Date(Date.now() + 1000));
    expect(await recall.deliver("topic:b")).toBe(0);
    code = 0;
    expect(await recall.deliver("topic:b")).toBe(1);
    expect(calls[1]).toEqual(["bridge", "send-to", "whatsapp", "W1", "hello"]);
    expect(await recall.deliver("topic:b")).toBe(0);
  });

  test("off by default: no command, nothing registered, no listener left behind", () => {
    const db = makeDb();
    const recall = createChannelRecall({ db, command: [] });
    expect(recall.register("topic:c", { platform: "discord", channel: "C1" })).toBe(false);
    expect(db.query("SELECT COUNT(*) AS n FROM channel_recalls").get()).toEqual({ n: 0 });
    const before = turnEndedListenerCount();
    recall.start()();
    expect(turnEndedListenerCount()).toBe(before);
  });
});
