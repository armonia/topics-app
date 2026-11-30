/**
 * Door B1 of the project pause: a paused project gets no goal judge and no
 * nudge. The round is parked and judged again on Continua, so the goal picks
 * up by itself after "Continua".
 * @covers USAGE-32, USAGE-30
 */
import { describe, expect, test, beforeEach } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Database } from "bun:sqlite";
import { createGoalContinuation, type TurnEndInfo } from "./goal-continuation";
import { setGoal } from "./goals";
import { PAUSED_PROJECT_ID, PAUSED_TOPIC_ID, pauseFixtureProject, pausedProjectDb, resumeFixtureProject } from "../../tests/helpers/paused-project";
import { heldCount, releaseHeld, resetHeldForTests } from "./turn-gate";

const MIG = join(import.meta.dir, "..", "db", "migrations");

let db: Database;
let judged: number;
let nudges: string[];

let timers: Array<() => void>;

function loop() {
  return createGoalContinuation({
    db,
    setTimer: (fn) => { timers.push(fn); return timers.length; },
    clearTimer: () => {},
    judge: async () => { judged++; return "continue"; },
    resend: async ({ text }) => { nudges.push(text); },
    announce: () => {},
    broadcast: () => {},
  });
}

const turn: TurnEndInfo = {
  sessionKey: `topic:${PAUSED_TOPIC_ID}`, topicId: PAUSED_TOPIC_ID, dispatched: false, end: "end_turn",
  discarded: false, pendingAsk: false, usedTools: true, lastAssistantText: "done a step",
};

beforeEach(() => {
  resetHeldForTests();
  db = pausedProjectDb();
  for (const f of ["064-topic-goals.sql", "20260903232650-goal-continuazione.sql"]) db.run(readFileSync(join(MIG, f), "utf-8"));
  setGoal(db, { topicId: PAUSED_TOPIC_ID, content: "finish the thing" });
  judged = 0;
  nudges = [];
  timers = [];
});

describe("goal nudge and judge vs a paused project", () => {
  test("paused: zero judge calls and zero nudges", async () => {
    pauseFixtureProject(db);
    expect(await loop()(turn)).toBe("skipped");
    expect(judged).toBe(0);
    expect(nudges).toHaveLength(0);
  });

  test("pause mid-turn, turn ends, Continua: the goal is nudged without any other turn end", async () => {
    pauseFixtureProject(db);
    expect(await loop()(turn)).toBe("skipped");
    expect(heldCount(PAUSED_PROJECT_ID)).toBe(1);
    resumeFixtureProject(db);
    await releaseHeld(PAUSED_PROJECT_ID);
    expect(judged).toBe(1);
    expect(nudges).toHaveLength(1);
  });

  test("a project that was never paused is judged as before", async () => {
    expect(await loop()(turn)).toBe("continued");
    expect(judged).toBe(1);
  });
});

describe("the deferred check-in vs a paused project", () => {
  test("paused when the timer fires: no check-in, no judge, no nudge, the timer is re-armed", async () => {
    const onTurnEnd = loop();
    await onTurnEnd({ ...turn, backgroundWork: true });
    expect(timers).toHaveLength(1);
    pauseFixtureProject(db);
    timers.shift()!();
    await Bun.sleep(20);
    expect(judged).toBe(0);
    expect(nudges).toHaveLength(0);
    expect(timers).toHaveLength(1);
  });

  test("after Continua the re-armed check-in runs", async () => {
    const onTurnEnd = loop();
    await onTurnEnd({ ...turn, backgroundWork: true });
    pauseFixtureProject(db);
    timers.shift()!();
    resumeFixtureProject(db);
    timers.shift()!();
    await Bun.sleep(20);
    expect(judged + nudges.length).toBeGreaterThan(0);
  });
});

describe("who resets the check-in budget", () => {
  // The route marks a message as a person's only when no agent sent it, so a
  // `fromAgent` message reaches the goal loop with `fromHuman: false`.
  async function delayAfterOneCheckIn(fromHuman: boolean): Promise<number> {
    const delays: number[] = [];
    const fire: Array<() => void> = [];
    const onTurnEnd = createGoalContinuation({
      db,
      setTimer: (fn, ms) => { fire.push(fn); delays.push(ms); return fire.length; },
      clearTimer: () => {},
      judge: async () => "continue",
      resend: async () => {},
      announce: () => {},
      broadcast: () => {},
    });
    await onTurnEnd({ ...turn, backgroundWork: true });
    fire.shift()!();
    await Bun.sleep(30);
    await onTurnEnd({ ...turn, backgroundWork: true, fromHuman });
    return delays[delays.length - 1]!;
  }

  test("a message that is not a person's (an agent's) does not give the check-ins back", async () => {
    const spent = await delayAfterOneCheckIn(false);
    const fresh = await delayAfterOneCheckIn(true);
    expect(spent).toBeGreaterThan(fresh);
  });
});
