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
import { TASK, dispatch, harness, poll, report } from "./task-dispatcher-remote-node-test-support";
import { emitHumanHoldChange } from "../lib/human-hold-events";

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
    const h = harness({ readRun: async () => report({ status: "todo", dispatchState: "queued" }) });
    h.seed();
    await dispatch(h);
    for (const m of [1, 2, 3, 4]) { at(m); await poll(h, 1); }
    expect(minutes(h)).toBe(0);
  });
});

/** A card that works here, with its turn left open. */
async function workingHere() {
  let opened: () => void = () => {};
  const open = new Promise<void>((done) => { opened = done; });
  const h = harness({}, { runTurn: () => { opened(); return new Promise<void>(() => {}); }, usageTickMs: 60 * MIN });
  h.seed();
  h.db.run("UPDATE tasks SET machine_id = NULL WHERE id = ?", [TASK]);
  await dispatch(h);
  await open;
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
