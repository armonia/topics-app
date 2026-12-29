/**
 * The `agent` action against a fake chat door: one turn per occurrence, the
 * boot resume's copy, the generic rules block's outcomes, and chat
 * fresh/keep/archive (T4 and T5 of change lavori-programmati-in-topics, rules
 * R15 to R20 and R27).
 *
 * @covers SCHED-05
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { addAgentJob, buildAgentEngine, fakeChatDoor, migratedDb, runsOf, scheduledJobClientMessageId } from "./agent-test-support";
import { AGENT_JOB_RULES_BLOCK } from "./agent-action";
import { BOARD_HOLD_KEY, clearProviderHold, setProviderHold } from "../lib/provider-hold";

let db: Database;
const clock = { now: new Date("2026-01-01T00:00:00.000Z") };
const advance = (minutes: number) => { clock.now = new Date(clock.now.getTime() + minutes * 60_000); };

beforeEach(() => {
  db = migratedDb();
  clock.now = new Date("2026-01-01T00:00:00.000Z");
});

afterEach(() => { clearProviderHold(BOARD_HOLD_KEY); });

describe("one turn per occurrence (R15)", () => {
  test("two ticks before the turn closes send it once", async () => {
    const chat = fakeChatDoor();
    const { engine, action } = buildAgentEngine(db, chat.door, clock);
    addAgentJob(db, clock, "j1");
    engine.tick();
    await action.idle();
    expect(chat.sent).toHaveLength(1);
    expect(chat.sent[0].prompt).toContain(AGENT_JOB_RULES_BLOCK);
    engine.tick();
    await action.idle();
    expect(chat.sent).toHaveLength(1);
    expect(runsOf(db, "j1")[0].status).toBe("running");
  });

  test("the key is the job and the occurrence, never the run's own id", async () => {
    const chat = fakeChatDoor();
    const { engine, action } = buildAgentEngine(db, chat.door, clock);
    addAgentJob(db, clock, "j1");
    engine.tick();
    await action.idle();
    const run = runsOf(db, "j1")[0];
    expect(chat.sent[0].clientMessageId).toBe(scheduledJobClientMessageId("j1", run.occurrence_key));
  });
});

describe("the job's model reaches the turn", () => {
  test("a job with a model sends it on the chat request, one without sends none", async () => {
    const chat = fakeChatDoor();
    const { engine, action } = buildAgentEngine(db, chat.door, clock);
    addAgentJob(db, clock, "with-model", { action: { model: "some-model-id" } });
    addAgentJob(db, clock, "plain");
    engine.tick();
    await action.idle();
    expect(chat.sent.find((m) => m.clientMessageId.startsWith("job:with-model:"))?.model).toBe("some-model-id");
    expect(chat.sent.find((m) => m.clientMessageId.startsWith("job:plain:"))?.model).toBeUndefined();
  });
});

describe("state read from the chat, not kept locally (R18)", () => {
  test("the run waits while the turn is open, and closes on its final text", async () => {
    const chat = fakeChatDoor();
    const { engine, action } = buildAgentEngine(db, chat.door, clock);
    addAgentJob(db, clock, "j1");
    engine.tick();
    await action.idle();
    engine.tick();
    await action.idle();
    expect(runsOf(db, "j1")[0].status).toBe("running");
    const { sessionKey, clientMessageId } = chat.sent[0];
    chat.answer(sessionKey, clientMessageId, "All done.\nNO_REPLY");
    engine.tick();
    await action.idle();
    expect(runsOf(db, "j1")[0].status).toBe("ok");
  });

  test("a boot resume's copy of the row closes the run with ITS outcome, and opens no second turn", async () => {
    const chat = fakeChatDoor();
    const { engine, action } = buildAgentEngine(db, chat.door, clock);
    addAgentJob(db, clock, "j1");
    engine.tick();
    await action.idle();
    const { sessionKey, clientMessageId } = chat.sent[0];
    const copyKey = `${clientMessageId}#r1`;
    chat.resumeCopy(sessionKey, clientMessageId, copyKey);
    chat.answer(sessionKey, copyKey, "Finished after the restart.\nNO_REPLY");
    engine.tick();
    await action.idle();
    expect(chat.sent).toHaveLength(1); // no second turn
    expect(runsOf(db, "j1")[0].status).toBe("ok");
  });

  test("the SSE body is drained before the turn counts as sent, so the writer never blocks on backpressure forever", async () => {
    const chat = fakeChatDoor();
    const realRoute = chat.door.route;
    const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
    const writer = writable.getWriter();
    chat.door.route = (async (req, url, pathname, method) => {
      const resp = await realRoute(req, url, pathname, method);
      if (!resp) return resp;
      return new Response(readable, { status: resp.status });
    }) as typeof chat.door.route;
    let turnOpenCalls = 0;
    const realTurnOpen = chat.door.turnOpen;
    chat.door.turnOpen = (sessionKey) => { turnOpenCalls++; return realTurnOpen(sessionKey); };

    const { engine, action } = buildAgentEngine(db, chat.door, clock);
    addAgentJob(db, clock, "j1");
    engine.tick();
    const idle = action.idle();
    // Enough real time for the route's own JSON parsing to settle onto the drain, before the body is closed.
    await new Promise((r) => setTimeout(r, 20));
    expect(chat.sent).toHaveLength(1);
    expect(turnOpenCalls).toBe(0); // sendTurn has not resolved yet: still draining the body

    await writer.close();
    await idle;
    expect(turnOpenCalls).toBeGreaterThan(0); // drained, sendTurn resolved "sent", pump went on to check the chat
    expect(runsOf(db, "j1")[0].status).toBe("running"); // chat.answer was never called: the turn itself is still open
  });

  test("409 stream_in_flight is not a fault: the next sweep sends it once the chat is free", async () => {
    const chat = fakeChatDoor();
    const { engine, action } = buildAgentEngine(db, chat.door, clock);
    addAgentJob(db, clock, "j1");
    chat.makeNextSendBusy();
    engine.tick();
    await action.idle();
    expect(chat.sent).toHaveLength(0);
    expect(runsOf(db, "j1")[0].status).toBe("running");
    expect(runsOf(db, "j1")[0].reason).toBeNull();
    // Refused as busy: a sweep 15 s later does not ask again, one past 30 s does.
    advance(0.25);
    engine.tick();
    await action.idle();
    expect(chat.sent).toHaveLength(0);
    advance(0.3);
    engine.tick();
    await action.idle();
    expect(chat.sent).toHaveLength(1);
  });
});

describe("the generic rules block's outcomes (R17)", () => {
  test("AUTOMATION_FAILED on the first line closes the run in error, text kept", async () => {
    const chat = fakeChatDoor();
    const { engine, action } = buildAgentEngine(db, chat.door, clock);
    addAgentJob(db, clock, "j1");
    engine.tick();
    await action.idle();
    const { sessionKey, clientMessageId } = chat.sent[0];
    chat.answer(sessionKey, clientMessageId, "AUTOMATION_FAILED: the API was down.\nTried twice.");
    engine.tick();
    await action.idle();
    const run = runsOf(db, "j1")[0];
    expect(run.status).toBe("error");
    expect(run.reason).toContain("AUTOMATION_FAILED");
  });

  test("NO_REPLY at the end is a normal close, not an error", async () => {
    const chat = fakeChatDoor();
    const { engine, action } = buildAgentEngine(db, chat.door, clock);
    addAgentJob(db, clock, "j1");
    engine.tick();
    await action.idle();
    const { sessionKey, clientMessageId } = chat.sent[0];
    chat.answer(sessionKey, clientMessageId, "Nothing to add.\nNO_REPLY");
    engine.tick();
    await action.idle();
    expect(runsOf(db, "j1")[0].status).toBe("ok");
  });

  test("a turn closed with no readable outcome is retried, and an error only once the delays run out (R19)", async () => {
    const chat = fakeChatDoor();
    const { engine, action } = buildAgentEngine(db, chat.door, clock);
    addAgentJob(db, clock, "j1", { schedule: { kind: "every", minutes: 600 } });
    engine.tick();
    await action.idle();
    for (const wait of [5, 15, 45]) {
      const last = chat.sent.at(-1)!;
      chat.cutWithNoOutcome(last.sessionKey, last.clientMessageId);
      engine.tick();
      await action.idle();
      expect(runsOf(db, "j1")[0].status).toBe("running");
      advance(wait);
      engine.tick();
      await action.idle();
    }
    expect(chat.sent).toHaveLength(4);
    const last = chat.sent.at(-1)!;
    chat.cutWithNoOutcome(last.sessionKey, last.clientMessageId);
    engine.tick();
    await action.idle();
    const run = runsOf(db, "j1")[0];
    expect(run.status).toBe("error");
    expect(run.reason).toContain("without a recorded outcome");
  });
});

describe("a transient fault is retried at 5, 15 and 45 minutes, never past the next round (R19)", () => {
  test("a send that fails is not an error: it goes again after 5 minutes", async () => {
    const chat = fakeChatDoor();
    const { engine, action } = buildAgentEngine(db, chat.door, clock);
    addAgentJob(db, clock, "j1", { schedule: { kind: "every", minutes: 600 } });
    chat.failSends(1);
    engine.tick();
    await action.idle();
    expect(chat.sent).toHaveLength(0);
    expect(runsOf(db, "j1")[0].status).toBe("running");
    expect(runsOf(db, "j1")[0].reason).toBeNull();
    advance(4);
    engine.tick();
    await action.idle();
    expect(chat.sent).toHaveLength(0);
    advance(1);
    engine.tick();
    await action.idle();
    expect(chat.sent).toHaveLength(1);
    chat.answer(chat.sent[0].sessionKey, chat.sent[0].clientMessageId, "Done.\nNO_REPLY");
    engine.tick();
    await action.idle();
    expect(runsOf(db, "j1")[0].status).toBe("ok");
  });

  test("the waits are 5, then 15, then 45 minutes, and the fourth failure closes the run in error", async () => {
    const chat = fakeChatDoor();
    const { engine, action } = buildAgentEngine(db, chat.door, clock);
    addAgentJob(db, clock, "j1", { schedule: { kind: "every", minutes: 600 } });
    chat.failSends(4);
    engine.tick();
    await action.idle();
    for (const wait of [5, 15, 45]) {
      advance(wait - 1);
      engine.tick();
      await action.idle();
      expect(runsOf(db, "j1")[0].status).toBe("running");
      advance(1);
      engine.tick();
      await action.idle();
    }
    expect(runsOf(db, "j1")[0].status).toBe("error");
  });

  test("a retry that would fall on or after the next round is not waited for", async () => {
    const chat = fakeChatDoor();
    const { engine, action } = buildAgentEngine(db, chat.door, clock);
    addAgentJob(db, clock, "j1", { schedule: { kind: "every", minutes: 10 } });
    chat.failSends(9);
    engine.tick();
    await action.idle();
    advance(5);
    engine.tick();
    await action.idle();
    // The 15 minute retry would land past the round at +10: closed now rather than waited for.
    expect(runsOf(db, "j1").some((run) => run.status === "error")).toBe(true);
  });
});

describe("the turn's duration cap (R19)", () => {
  test("a turn past its cap is stopped and the run closes timeout", async () => {
    const chat = fakeChatDoor();
    const { engine, action } = buildAgentEngine(db, chat.door, clock);
    addAgentJob(db, clock, "j1", { schedule: { kind: "every", minutes: 600 }, action: { timeoutMs: 20 * 60_000 } });
    engine.tick();
    await action.idle();
    advance(19);
    engine.tick();
    await action.idle();
    expect(runsOf(db, "j1")[0].status).toBe("running");
    advance(2);
    engine.tick();
    await action.idle();
    expect(chat.stopped).toEqual([chat.sent[0].sessionKey]);
    expect(runsOf(db, "j1")[0].status).toBe("timeout");
  });
  test("a turn still streaming past its cap closes timeout from the drain outcome, with one stop", async () => {
    const chat = fakeChatDoor();
    // A stream that never ends, and a clock that moves past the cap while the send is in flight.
    const door = {
      ...chat.door,
      route: async (...args: Parameters<typeof chat.door.route>) => {
        await chat.door.route(...args);
        clock.now = new Date(clock.now.getTime() + 21 * 60_000);
        return new Response(new ReadableStream<Uint8Array>({ start() {} }), { status: 200 });
      },
    };
    const { engine, action } = buildAgentEngine(db, door, clock);
    addAgentJob(db, clock, "j1", { schedule: { kind: "every", minutes: 600 }, action: { timeoutMs: 20 * 60_000 } });
    engine.tick();
    await action.idle();
    expect(chat.stopped).toEqual([chat.sent[0].sessionKey]);
    expect(runsOf(db, "j1")[0].status).toBe("timeout");
  });
});

describe("the board's brakes (R8, R27)", () => {
  const holdBoard = () => setProviderHold({ untilMs: clock.now.getTime() + 24 * 3_600_000, window: "five_hour", reason: "board wall", provider: BOARD_HOLD_KEY }, clock.now.getTime());

  test("a recurring job under the board's brake is skipped, and the next one starts at its own time", async () => {
    const chat = fakeChatDoor();
    const { engine, action } = buildAgentEngine(db, chat.door, clock);
    addAgentJob(db, clock, "j1", { schedule: { kind: "every", minutes: 60 } });
    holdBoard();
    engine.tick();
    await action.idle();
    const [run] = runsOf(db, "j1");
    expect(run.status).toBe("skipped");
    expect(run.cause).toBe("provider");
    expect(chat.sent).toHaveLength(0);
    clearProviderHold(BOARD_HOLD_KEY);
    advance(60);
    engine.tick();
    await action.idle();
    expect(chat.sent).toHaveLength(1);
  });

  test("an `at` job waits for the brake to lift, up to 12 hours", async () => {
    const chat = fakeChatDoor();
    const { engine, action } = buildAgentEngine(db, chat.door, clock);
    addAgentJob(db, clock, "j1", { schedule: { kind: "at", at: clock.now.toISOString() } });
    holdBoard();
    engine.tick();
    await action.idle();
    expect(runsOf(db, "j1")[0].status).toBe("pending");
    advance(11 * 60);
    engine.tick();
    expect(runsOf(db, "j1")[0].status).toBe("pending");
    clearProviderHold(BOARD_HOLD_KEY);
    engine.tick();
    await action.idle();
    expect(chat.sent).toHaveLength(1);
  });

  test("an `at` job still held after 12 hours is skipped", async () => {
    const chat = fakeChatDoor();
    const { engine } = buildAgentEngine(db, chat.door, clock);
    addAgentJob(db, clock, "j1", { schedule: { kind: "at", at: clock.now.toISOString() } });
    holdBoard();
    engine.tick();
    advance(12 * 60 + 1);
    setProviderHold({ untilMs: clock.now.getTime() + 3_600_000, window: "five_hour", reason: "board wall", provider: BOARD_HOLD_KEY }, clock.now.getTime());
    engine.tick();
    expect(runsOf(db, "j1")[0].status).toBe("skipped");
  });

  test("a brake on another provider does not stop a job on this one", async () => {
    const chat = fakeChatDoor();
    const { engine, action } = buildAgentEngine(db, chat.door, clock, { provider: () => "codex" });
    addAgentJob(db, clock, "j1");
    holdBoard();
    engine.tick();
    await action.idle();
    expect(chat.sent).toHaveLength(1);
  });

  test("a paused project holds the job like a brake", async () => {
    const chat = fakeChatDoor();
    const { engine } = buildAgentEngine(db, chat.door, clock, { projectPaused: () => true });
    addAgentJob(db, clock, "j1");
    engine.tick();
    expect(runsOf(db, "j1")[0].status).toBe("skipped");
  });

  test("a person's run now does not ask the brakes", async () => {
    const chat = fakeChatDoor();
    const { engine, action } = buildAgentEngine(db, chat.door, clock);
    addAgentJob(db, clock, "j1", { schedule: { kind: "every", minutes: 600 }, nextRunAt: new Date(clock.now.getTime() + 3_600_000).toISOString() });
    holdBoard();
    engine.runNow("j1");
    await action.idle();
    expect(chat.sent).toHaveLength(1);
  });
});
