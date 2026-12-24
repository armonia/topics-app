/**
 * The clock of a card on the real service: what `agent_ms` says at any moment,
 * the estimate it left with, and the marks both leave behind.
 *
 * @covers KANBAN-WORK-CLOCK-01, KANBAN-WORK-METER-03
 */
import { beforeEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { createTaskService, type TaskService } from "../tasks";
import { freshDb } from "../tasks-test-db";
import { workedMs, cardClock } from "../../../shared/work-measure";

const PID = "board-1";
const MIN = 60_000;
const T0 = Date.parse("2026-12-23T10:00:00.000Z");

let db: Database;
let svc: TaskService;
let minute = 0;
const at = (m: number) => { minute = m; };
const nowMs = () => T0 + minute * MIN;

/** A closed card of the board that took `minutes`: the history an estimate is read from. */
function closed(minutes: number): void {
  const t = svc.create({ projectId: PID, text: `closed in ${minutes}` });
  db.run("UPDATE tasks SET status = 'done', agent_ms = ?, completed_at = ? WHERE id = ?", [minutes * MIN, new Date(nowMs()).toISOString(), t.id]);
}
function atWork(text = "the card"): string {
  const t = svc.create({ projectId: PID, text, status: "todo" });
  db.run("UPDATE tasks SET status = 'in_progress' WHERE id = ?", [t.id]);
  return t.id;
}
const card = (id: string) => svc.get(id)!.task;
const worked = (id: string) => workedMs(cardClock(card(id)), nowMs()) / MIN;
const booked = (id: string) => card(id).agentMs / MIN;
interface Mark { kind: string; w: number; e: number | null; reason: string }
const marks = (id: string) =>
  (db.query("SELECT kind, worked_ms AS w, estimate_ms AS e, reason FROM task_work_marks WHERE task_id = ? ORDER BY id").all(id) as Mark[])
    .map((m) => [m.kind, m.w / MIN, m.e === null ? null : m.e / MIN, m.reason]);

beforeEach(() => {
  db = freshDb();
  minute = 0;
  svc = createTaskService(db, { now: () => new Date(nowMs()).toISOString() });
});

describe("the time worked", () => {
  test("is true while the turn is open, and booked as it goes", () => {
    const id = atWork();
    svc.startWork({ taskId: id });
    at(3);
    expect(worked(id)).toBe(3);
    svc.bookWork({ taskId: id });
    expect(booked(id)).toBe(3);
    at(5);
    expect(worked(id)).toBe(5);
    expect(svc.stopWork({ taskId: id })!.agentMs).toBe(5 * MIN);
    at(60);
    expect(worked(id)).toBe(5);
  });

  test("booking says nothing to the board: the sum did not change", () => {
    const id = atWork();
    svc.startWork({ taskId: id });
    const before = card(id).updatedAt;
    at(2);
    svc.bookWork({ taskId: id });
    expect(card(id).updatedAt).toBe(before);
  });

  test("a wait is not work, and the restart goes on from where it stopped", () => {
    const id = atWork();
    svc.startWork({ taskId: id });
    at(4);
    expect(svc.holdWork({ taskId: id, reason: "question" })!.workHeld).toEqual({ since: new Date(nowMs()).toISOString(), reason: "question" });
    at(50);
    expect(worked(id)).toBe(4);
    expect(svc.startWork({ taskId: id, reason: "answered" })!.workHeld).toBeUndefined();
    at(53);
    expect(worked(id)).toBe(7);
    expect(marks(id)).toEqual([["hold", 4, null, "question"], ["resume", 4, null, "answered"]]);
  });

  test("hours the machine slept through are not work; a run elsewhere that went on is", () => {
    const here = atWork("here");
    svc.startWork({ taskId: here });
    at(2); svc.bookWork({ taskId: here });
    at(300); svc.bookWork({ taskId: here });
    expect(booked(here)).toBe(2);

    const there = atWork("there");
    svc.startWork({ taskId: there });
    at(340); svc.bookWork({ taskId: there, wentOn: true });
    expect(booked(there)).toBe(40);
  });

  test("a stretch thrown away is told: the board holds a start hours old", () => {
    const id = atWork();
    const seen = svc.startWork({ taskId: id })!;
    at(2); expect(svc.bookWork({ taskId: id })).toBeNull();
    at(300);
    const told = svc.bookWork({ taskId: id });
    expect(workedMs(cardClock(seen), nowMs()) / MIN).toBe(300);
    expect(told && workedMs(cardClock(told), nowMs()) / MIN).toBe(2);

    at(600);
    const adopted = svc.startWork({ taskId: id });
    expect(adopted && workedMs(cardClock(adopted), nowMs()) / MIN).toBe(2);
  });

  test("the card carries where its work was taken up again, and a wait inside a turn is not such a place", () => {
    const id = atWork();
    svc.startWork({ taskId: id });
    expect(card(id).workCuts).toBeUndefined();
    at(4); svc.holdWork({ taskId: id, reason: "question" });
    at(9); svc.startWork({ taskId: id, reason: "answered" });
    at(12); svc.stopWork({ taskId: id });
    at(60); svc.startWork({ taskId: id });
    at(62); svc.stopWork({ taskId: id });
    at(70); svc.startWork({ taskId: id });
    expect(card(id).workCuts).toEqual([7 * MIN, 9 * MIN]);
    expect(svc.list({ scope: "project", projectId: PID }).find((t) => t.id === id)?.workCuts).toEqual([7 * MIN, 9 * MIN]);
  });

  test("a card left on a question keeps its wait until somebody takes it up", () => {
    const [asked, frozen] = [atWork("asked"), atWork("frozen")];
    for (const id of [asked, frozen]) svc.startWork({ taskId: id });
    at(4);
    svc.holdWork({ taskId: asked, reason: "question" });
    svc.holdWork({ taskId: frozen, reason: "load" });
    expect(svc.stopForgottenWork(() => false).map((t) => t.id)).toEqual([frozen]);
    expect(card(asked).workHeld?.reason).toBe("question");
    db.run("UPDATE tasks SET status = 'review' WHERE id = ?", [asked]);
    expect(svc.stopForgottenWork(() => false).map((t) => t.id)).toEqual([asked]);
  });

  test("a run seen over long after its end counts up to its last sign of life", () => {
    const id = atWork();
    svc.startWork({ taskId: id });
    at(400);
    svc.stopWork({ taskId: id, lastAliveAt: T0 + 20 * MIN });
    expect(booked(id)).toBe(20);
  });

  test("a clock no run owns is stopped; one on another machine waits for its run", () => {
    const [mine, lost, remote] = [atWork("mine"), atWork("lost"), atWork("remote")];
    for (const id of [mine, lost, remote]) svc.startWork({ taskId: id });
    db.run("UPDATE tasks SET node_run_open = 1 WHERE id = ?", [remote]);
    at(1);
    expect(svc.stopForgottenWork((id) => id === mine).map((t) => t.id)).toEqual([lost]);
    expect(card(mine).workSince).toBeDefined();
    expect(card(remote).workSince).toBeDefined();
    svc.closeNodeRun(remote);
    expect(card(remote).workSince).toBeUndefined();
    expect(booked(remote)).toBe(1);
  });
});

describe("the estimate", () => {
  test("is written at the first start and never again, whatever closes later", () => {
    for (const m of [10, 20, 30, 40, 100]) closed(m);
    const id = atWork();
    const first = svc.startWork({ taskId: id })!.estimate!;
    expect(first.firstMs).toBe(38 * MIN);
    at(4); svc.stopWork({ taskId: id });
    for (let i = 0; i < 20; i++) closed(400);
    at(5); svc.startWork({ taskId: id });
    expect(card(id).estimate).toEqual(first);
    expect(marks(id)).toEqual([["estimate", 0, 38, "closed-cards:5"], ["resume", 4, null, "next-turn"]]);
  });

  test("its one revision is written down when the card gets there", () => {
    for (const m of [10, 20, 30, 40, 100]) closed(m);
    const id = atWork();
    svc.startWork({ taskId: id });
    for (let m = 1; m <= 90; m++) { at(m); svc.bookWork({ taskId: id }); }
    // Three quarters of 38 is 28.5: too few cards lasted longer, so the time left is taken equal to the time spent.
    expect(marks(id)).toEqual([["estimate", 0, 38, "closed-cards:5"], ["revision", 29, 57, "still-running"]]);
  });

  test("a run already under way when its time is first counted gets none, now or later", () => {
    for (const m of [10, 20, 30, 40, 100]) closed(m);
    const id = atWork();
    expect(svc.startWork({ taskId: id, underWay: true })!.estimate).toBeUndefined();
    at(3); svc.stopWork({ taskId: id });
    at(4);
    expect(svc.startWork({ taskId: id })!.estimate).toBeUndefined();
    expect(worked(id)).toBe(3);
  });

  test("a card that worked before it was written has none: it is not made up", () => {
    for (const m of [10, 20, 30, 40, 100]) closed(m);
    const old = atWork("old");
    db.run("UPDATE tasks SET agent_ms = 60000 WHERE id = ?", [old]);
    expect(svc.startWork({ taskId: old })!.estimate).toBeUndefined();
    const billed = atWork("billed");
    db.run("UPDATE tasks SET agent_tokens = 5000 WHERE id = ?", [billed]);
    expect(svc.startWork({ taskId: billed })!.estimate).toBeUndefined();
  });
});
