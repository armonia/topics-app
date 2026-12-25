/**
 * A chat that waits on a pull request (`wait_for_pr`) is not idle: the wait's
 * outcome wakes it. On 23/12 such a chat got «Objective still open» 4 times in
 * two hours with nothing to do, re-reading 320-340k tokens each time.
 *
 * @covers CHAT-GOALLOOP-01
 */
import { beforeEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Database } from "bun:sqlite";
import { createGoalContinuation, type TurnEndInfo } from "./goal-continuation";
import { setGoal } from "./goals";
import { MAIL_WAKE_KEY_PREFIX } from "../mail/waits/chat-wake";
import { PAUSED_TOPIC_ID as TOPIC, pausedProjectDb } from "../../tests/helpers/paused-project";

const MIG = join(import.meta.dir, "..", "db", "migrations");
const SK = `topic:${TOPIC}`;
const NOW = Date.parse("2026-12-23T17:00:00Z");

let db: Database;
let judged: number;
let nudges: string[];
let timers: Array<() => void>;

const loop = () => createGoalContinuation({
  db,
  now: () => NOW,
  setTimer: (fn) => { timers.push(fn); return timers.length; },
  clearTimer: () => {},
  judge: async () => { judged++; return "continue"; },
  resend: async ({ text }) => { nudges.push(text); },
  announce: () => {},
  broadcast: () => {},
});

const turn: TurnEndInfo = {
  sessionKey: SK, topicId: TOPIC, dispatched: false, end: "end_turn",
  discarded: false, pendingAsk: false, usedTools: true, lastAssistantText: "waiting for the PR",
};

function openWait(expiresAt = "2026-12-24T17:00:00Z") {
  db.run("INSERT INTO pr_waits (id, session_key, repo, pr_number, until_event, expires_at, created_at) VALUES ('w1', ?, 'o/r', 7, 'merged', ?, ?)",
    [SK, new Date(expiresAt).toISOString(), new Date(NOW).toISOString()]);
}
const closeWait = (wakeState: "pending" | "delivered") =>
  db.run("UPDATE pr_waits SET state = 'matched', wake_state = ? WHERE id = 'w1'", [wakeState]);
const storeWakeRow = () =>
  db.run("INSERT INTO messages (id, session_key, role, content, client_message_id, timestamp, sort_order) VALUES ('m1', ?, 'user', 'merged', ?, ?, 0)",
    [SK, `${MAIL_WAKE_KEY_PREFIX}w1`, new Date(NOW).toISOString()]);

beforeEach(() => {
  db = pausedProjectDb(); // never paused here: only the base schema is wanted
  for (const f of ["064-topic-goals.sql", "20260903232650-goal-continuazione.sql", "20261221182438-pr-waits.sql"]) db.exec(readFileSync(join(MIG, f), "utf-8"));
  db.run("CREATE TABLE messages (id TEXT, session_key TEXT, role TEXT, content TEXT, client_message_id TEXT, timestamp TEXT, sort_order INTEGER)");
  setGoal(db, { topicId: TOPIC, content: "land the PR" });
  judged = 0;
  nudges = [];
  timers = [];
});

describe("goal loop vs an open pull request wait", () => {
  test("open wait: no judge, no nudge; once delivered the push is back", async () => {
    openWait();
    const onTurnEnd = loop();
    expect(await onTurnEnd(turn)).toBe("background");
    expect(judged).toBe(0);
    expect(nudges).toHaveLength(0);
    closeWait("delivered");
    expect(await onTurnEnd(turn)).toBe("continued");
    expect(nudges).toHaveLength(1);
  });

  test("outcome not delivered yet: the goal waits for the wake", async () => {
    openWait();
    closeWait("pending");
    expect(await loop()(turn)).toBe("background");
    expect(nudges).toHaveLength(0);
  });

  test("the turn answering the outcome is judged, though the row is still marked pending", async () => {
    openWait();
    closeWait("pending");
    storeWakeRow();
    expect(await loop()(turn)).toBe("continued");
  });

  test("an expired wait holds nothing", async () => {
    openWait("2026-12-23T16:59:00Z");
    expect(await loop()(turn)).toBe("continued");
  });

  test("another chat's wait holds nothing", async () => {
    openWait();
    db.run("UPDATE pr_waits SET session_key = 'topic:other'");
    expect(await loop()(turn)).toBe("continued");
  });

  test("the check-in of a wait still open says the work is still running", async () => {
    openWait();
    await loop()(turn);
    expect(timers).toHaveLength(1);
    timers[0]!();
    await Bun.sleep(0);
    expect(nudges).toHaveLength(1);
    expect(nudges[0]).toContain("still running");
  });
});
