/**
 * A card's time is true WHILE its agent works, on this machine and on another
 * one. On 23/12 fourteen of the nineteen cards at work or just delivered read
 * zero: the time was booked at the end of a turn, and never for a run elsewhere.
 *
 * Read straight off the table, like a list does, so the same assertions run on
 * the code of before.
 *
 * @covers KANBAN-WORK-CLOCK-01
 */
import { afterEach, describe, expect, it, setSystemTime } from "bun:test";
import { TASK, dispatch, flush, harness, poll, report } from "./task-dispatcher-remote-node-test-support";
import { emitHumanHoldChange } from "../lib/human-hold-events";
import { beginAsk, endAsk } from "../lib/ask-user-bridge";
import type { DispatcherDeps } from "./task-dispatcher-types";

const MIN = 60_000;
const START = Date.parse("2026-12-23T10:00:00.000Z");
const at = (minutes: number) => { setSystemTime(new Date(START + minutes * MIN)); };
afterEach(() => { setSystemTime(); });

const minutes = (h: ReturnType<typeof harness>): number =>
  Math.round((h.db.query("SELECT agent_ms AS ms FROM tasks WHERE id = ?").get(TASK) as { ms: number }).ms / MIN);

describe("a card on another machine", () => {
  it("counts its time while it runs, and stops when the run is over", async () => {
    at(0);
    let answer = report({ status: "in_progress", dispatchState: "working" });
    const h = harness({ readRun: async () => answer });
    h.seed();
    await dispatch(h);
    for (const m of [1, 2, 3, 4]) { at(m); await poll(h, 1); }
    expect(minutes(h)).toBeGreaterThanOrEqual(3);

    answer = report({ status: "todo", dispatchState: "waiting" });
    at(5); await poll(h, 1);
    const stopped = minutes(h);
    at(90); await poll(h, 1);
    expect(minutes(h)).toBe(stopped);
  });

  it("does not count the time it waits in that machine's queue", async () => {
    at(0);
    let answer = report({ status: "todo", dispatchState: "queued" });
    const h = harness({ readRun: async () => answer });
    h.seed();
    await dispatch(h);
    for (const m of [1, 2, 3, 4]) { at(m); await poll(h, 1); }
    expect(minutes(h)).toBe(0);
    // Zero alone would also be the card nobody keeps the time of: from here it works, and only this counts.
    answer = report({ status: "in_progress", dispatchState: "working" });
    for (const m of [5, 6, 7, 8]) { at(m); await poll(h, 1); }
    expect(minutes(h)).toBe(3);
  });

  const estimate = (h: ReturnType<typeof harness>) =>
    (h.db.query("SELECT estimate_first_ms AS ms FROM tasks WHERE id = ?").get(TASK) as { ms: number | null }).ms;
  /** Five cards that took ten minutes, on every board there is: the history an estimate needs. */
  const history = (h: ReturnType<typeof harness>) => {
    for (let i = 0; i < 5; i++) h.db.run("INSERT INTO tasks (id, project_id, text, status, created_at, updated_at, completed_at, agent_ms) SELECT ?, project_id, 'closed', 'done', created_at, updated_at, updated_at, ? FROM tasks WHERE id = ?", [`closed-${i}`, 10 * MIN, TASK]);
  };

  it("leaves with an estimate, after a queue or a preparation over there too, but not when it had begun unseen", async () => {
    for (const [first, seenAt, expected] of [
      [null, 0.5, 10 * MIN],
      ["queued", 9, 10 * MIN],
      ["starting", 9, 10 * MIN],
      // This server was away for the first minutes of the run: what it counts is a part of it.
      [null, 9, null],
    ] as const) {
      at(0);
      let answer: ReturnType<typeof report> | null = first ? report({ status: first === "queued" ? "todo" : "in_progress", dispatchState: first }) : null;
      const h = harness({ readRun: async () => { if (!answer) throw new Error("away"); return answer; } });
      h.seed();
      history(h);
      await dispatch(h);
      h.db.run("UPDATE tasks SET in_progress_at = ? WHERE id = ?", [new Date(START).toISOString(), TASK]);
      if (first) { at(1); await poll(h, 1); }
      answer = report({ status: "in_progress", dispatchState: "working" });
      at(seenAt); await poll(h, 1);
      expect(estimate(h), `${first ?? "straight to work"}, seen at minute ${seenAt}`).toBe(expected);
    }
  });
});

/** A card that works here, with its turn left open. */
async function workingHere(deps: Partial<DispatcherDeps> = {}, waitOpen = true) {
  let opened: () => void = () => {};
  const open = new Promise<void>((done) => { opened = done; });
  const h = harness({}, { runTurn: () => { opened(); return new Promise<void>(() => {}); }, usageTickMs: 60 * MIN, ...deps });
  h.seed();
  h.db.run("UPDATE tasks SET machine_id = NULL WHERE id = ?", [TASK]);
  await dispatch(h);
  if (waitOpen) await open;
  const session = (h.db.query("SELECT assigned_topic_id AS id FROM tasks WHERE id = ?").get(TASK) as { id: string }).id;
  return { h, session: `topic:${session}` };
}

describe("a card on this machine", () => {
  it("counts its first turn while it is still open", async () => {
    at(0);
    const { h } = await workingHere();
    for (const m of [1, 2, 3]) { at(m); await poll(h, 1); }
    expect(minutes(h)).toBe(3);
  });

  it("stands still while a question waits for a person, then goes on", async () => {
    at(0);
    const { h, session } = await workingHere();
    at(2); await poll(h, 1);
    emitHumanHoldChange({ sessionKey: session, phase: "held", source: "ask" });
    for (const m of [10, 11, 12]) { at(m); await poll(h, 1); }
    expect(minutes(h)).toBe(2);
    expect(h.task().workHeld?.reason).toBe("question");
    emitHumanHoldChange({ sessionKey: session, phase: "released", source: "ask" });
    at(14); await poll(h, 1);
    expect(minutes(h)).toBe(4);
  });

  it("a freeze inside a question does not start the clock again until both are gone", async () => {
    at(0);
    const { h, session } = await workingHere();
    emitHumanHoldChange({ sessionKey: session, phase: "held", source: "ask" });
    h.dispatcher.holdWork(TASK, `cpu:${process.pid}`, "load");
    emitHumanHoldChange({ sessionKey: session, phase: "released", source: "ask" });
    at(5); await poll(h, 1);
    expect(minutes(h)).toBe(0);
    h.dispatcher.releaseWork(TASK, `cpu:${process.pid}`);
    at(7); await poll(h, 1);
    expect(minutes(h)).toBe(2);
  });

  it("a window that was open through a sleep is told what counts", async () => {
    at(0);
    const cards: Array<{ agentMs: number; workSince?: string }> = [];
    const { h } = await workingHere({ broadcast: (frame) => { if (frame.type === "task:updated") cards.push(frame.task as (typeof cards)[number]); } });
    at(2); await poll(h, 1);
    // What a window counts from the last card it was sent.
    const shown = () => { const { agentMs, workSince } = cards.at(-1)!; return (agentMs + Date.now() - Date.parse(workSince!)) / MIN; };
    expect(shown()).toBe(2);
    const told = cards.length;
    at(3); await poll(h, 1);
    expect(cards.length).toBe(told);
    at(300); await poll(h, 1);
    expect(shown()).toBe(3);
  });

  const running = (h: ReturnType<typeof harness>) =>
    (h.db.query("SELECT work_since AS since FROM tasks WHERE id = ?").get(TASK) as { since: string | null }).since !== null;

  it("stops with its turn, at the minute the turn ends", async () => {
    at(0);
    let end: () => void = () => {};
    const { h } = await workingHere({ runTurn: () => new Promise<void>((done) => { end = done; }) }, false);
    at(3);
    h.db.run("UPDATE tasks SET status = 'review' WHERE id = ?", [TASK]);
    end();
    await flush(40);
    expect(running(h)).toBe(false);
    expect(minutes(h)).toBe(3);
  });

  it("a clock left running by a turn nobody owns is stopped at the next pass", async () => {
    at(0);
    const h = harness();
    h.seed();
    h.db.run("UPDATE tasks SET status = 'review', machine_id = NULL, work_since = ? WHERE id = ?", [new Date(START).toISOString(), TASK]);
    at(2); await poll(h, 1);
    expect(running(h)).toBe(false);
    expect(minutes(h)).toBe(2);
  });

  it("a server that stepped down does not stop the clocks of the one at work", async () => {
    at(0);
    const { h } = await workingHere();
    const steppedDown = harness({}, { svc: h.svc, isActive: () => false });
    await steppedDown.dispatcher.reconcile({ reason: "poll" });
    await flush();
    for (const m of [1, 2, 3]) { at(m); await poll(h, 1); }
    expect(minutes(h)).toBe(3);
  });

  /** The server restarts with a question on screen, and the turn is taken up again where it was. */
  async function restartedOnAQuestion() {
    at(0);
    const { h, session } = await workingHere({ hasLiveSession: async () => true, reattach: () => new Promise<void>(() => {}) });
    at(2); await poll(h, 1);
    beginAsk(session);
    const next = h.restart();
    // What the bridge knew died with the server.
    endAsk(session);
    const pass = async (m: number) => { at(m); await next.reconcile({ reason: "poll" }); await flush(); };
    await next.reconcile({ reason: "boot" });
    await flush();
    return { h, session, pass };
  }

  it("a question open across a restart still holds the clock, until it is answered", async () => {
    const { h, session, pass } = await restartedOnAQuestion();
    await pass(3);
    beginAsk(session);
    for (const m of [4, 9, 14]) await pass(m);
    expect(minutes(h)).toBe(2);
    expect(h.task().workHeld?.reason).toBe("question");
    endAsk(session);
    await pass(17);
    expect(minutes(h)).toBe(5);
  });

  it("a question nobody asks again after a restart does not hold the clock for good", async () => {
    const { h, pass } = await restartedOnAQuestion();
    await pass(5);
    expect(h.task().workHeld).toBeUndefined();
    await pass(8);
    expect(minutes(h)).toBe(5);
  });

  it("a command that died frozen lets the card go on", async () => {
    at(0);
    const { h } = await workingHere();
    // No process has this pid: past the largest macOS and Linux hand out by default.
    h.dispatcher.holdWork(TASK, "swap:99999999", "load");
    at(1); await poll(h, 1);
    expect(h.task().workHeld).toBeUndefined();
    at(3); await poll(h, 1);
    expect(minutes(h)).toBe(2);
  });
});
