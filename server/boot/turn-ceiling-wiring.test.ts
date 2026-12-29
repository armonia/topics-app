/**
 * What the machine ceiling counts and keeps, as the server wires it.
 *
 * @covers TURN-CEILING-01
 */
import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { testTmpDir } from "../../tests/integration/helpers";
import { beginAsk, endAsk } from "../lib/ask-user-bridge";
import { awaitingPersonSince } from "../lib/awaiting-person";
import { createTurnLedger } from "../lib/turn-ledger";
import { createTurnCeiling, setSharedTurnCeiling, sharedTurnCeiling, turnCeilingDefaults } from "../services/turn-ceiling";
import { heldTurnFile, openTurnSessions, wireTurnCeiling } from "./turn-ceiling-wiring";

const ROOT = testTmpDir("turn-ceiling-wiring");
afterAll(() => { rmSync(ROOT, { recursive: true, force: true }); });

describe("the machine ceiling and chats waiting for a person", () => {
  test("12 chats open, 4 of them waiting: a resume starts without queueing", () => {
    const db = new Database(":memory:");
    db.run("CREATE TABLE messages (session_key TEXT, sort_order INTEGER, tool_calls TEXT, blocks TEXT)");
    const chats = Array.from({ length: 12 }, (_, i) => `topic:${i}`);
    // The four ways a turn waits: a question on its row (two), on the bridge, in the provider.
    const asking = JSON.stringify([{ kind: "tool", toolCall: { name: "ask_user_question", status: "waiting_for_input" } }]);
    for (const sk of chats.slice(0, 2)) db.run("INSERT INTO messages VALUES (?, 1, NULL, ?)", [sk, asking]);
    beginAsk(chats[2]!);
    const activeStreams = new Map(chats.map((sk) => [sk, true]));
    const waits = (sk: string) => awaitingPersonSince(db, sk, () => (sk === chats[3] ? 1 : null)) != null;
    const ceiling = createTurnCeiling(
      { activeSessions: () => openTurnSessions(activeStreams, createTurnLedger(), waits), loadPerCore: () => null },
      turnCeilingDefaults(12, {}),
    );
    try {
      expect(ceiling.full()).toBeNull();
      expect(ceiling.tryAdmit("topic:resume")).toBe(true);
      expect(ceiling.queued()).toEqual([]);
    } finally {
      ceiling.stop();
      endAsk(chats[2]!);
      db.close();
    }
  });
});

describe("the cost of counting the places", () => {
  // @covers TURN-CEILING-06
  test("twenty turns asking at once read each open chat once", () => {
    let reads = 0;
    const db = { query: () => ({ get: () => { reads += 1; return null; } }) } as unknown as Database;
    const saved = { off: process.env.TOPICS_MAX_ACTIVE_TURNS, e2e: process.env.TOPICS_E2E, data: process.env.DATA_DIR };
    process.env.DATA_DIR = ROOT;
    delete process.env.TOPICS_MAX_ACTIVE_TURNS;
    delete process.env.TOPICS_E2E;
    wireTurnCeiling({ activeStreams: new Map([["topic:a", true], ["topic:b", true]]), turnLedger: createTurnLedger(), broadcast: () => {}, db });
    try {
      for (let i = 0; i < 20; i++) sharedTurnCeiling()!.tryAdmit(`topic:waiting-${i}`);
      expect(reads).toBe(2);
    } finally {
      sharedTurnCeiling()!.stop();
      setSharedTurnCeiling(null);
      if (saved.off != null) process.env.TOPICS_MAX_ACTIVE_TURNS = saved.off;
      if (saved.e2e != null) process.env.TOPICS_E2E = saved.e2e;
      if (saved.data != null) process.env.DATA_DIR = saved.data;
      else delete process.env.DATA_DIR;
    }
  });
});

describe("the line across a restart", () => {
  /** A server process over a full machine; the file is all the next one gets. */
  function boot(path: string, clock: { now: number }) {
    return createTurnCeiling(
      {
        now: () => clock.now, activeSessions: () => ["busy"], loadPerCore: () => null,
        lineMarks: heldTurnFile(path).lineMarks, setTimer: () => 1, clearTimer: () => {},
      },
      { ...turnCeilingDefaults(12, {}), maxActive: 1 },
    );
  }
  const MIN = 60_000;

  test("a turn 15 minutes in line starts within 5 more after a restart, ahead of a newer one", async () => {
    const path = join(ROOT, "held-turns.json");
    const clock = { now: 1_000_000 };
    const first = boot(path, clock);
    void first.admit("old");
    clock.now += 15 * MIN;
    first.stop();

    const second = boot(path, clock);
    const started: string[] = [];
    // The newer one comes back first: the older one still goes ahead of it.
    void second.admit("new").then(() => started.push("new"));
    void second.admit("old").then(() => started.push("old"));
    clock.now += 5 * MIN;
    second.pump();
    await Promise.resolve();
    expect(started).toEqual(["old"]);
  });

  test("a second restart before the turn is back keeps its time, and an opened turn forgets it", () => {
    const path = join(ROOT, "held-turns-twice.json");
    const clock = { now: 1_000_000 };
    const first = boot(path, clock);
    void first.admit("a");
    first.stop();
    clock.now += MIN;
    boot(path, clock).stop();
    expect(heldTurnFile(path).lineMarks.all()).toEqual([["a", 1_000_000]]);
    const third = boot(path, clock);
    third.release("a");
    third.started("a");
    expect(heldTurnFile(path).lineMarks.all()).toEqual([]);
  });

  test("a mark left by a wait long gone is dropped, not inherited", () => {
    const path = join(ROOT, "held-turns-stale.json");
    heldTurnFile(path).lineMarks.put("gone", 1_000_000);
    boot(path, { now: 1_000_000 + 61 * MIN }).stop();
    expect(heldTurnFile(path).lineMarks.all()).toEqual([]);
  });

  test("the marks are not held messages: nothing is sent for them", () => {
    const store = heldTurnFile(join(ROOT, "held-turns-mixed.json"));
    store.put({ id: "m", sessionKey: "a", payload: "{}" });
    store.lineMarks.put("a", 1);
    expect(store.all().map((t) => t.id)).toEqual(["m"]);
    store.delete("m");
    expect(store.lineMarks.all()).toEqual([["a", 1]]);
  });
});
