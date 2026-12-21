/**
 * A WAIT REWORDED IS STILL THE SAME WAIT, FOR THE CLOCK.
 *
 * Card 60c4b56a: five waits in three days (240, 480, 720, 1440, 1440 min)
 * on the same condition, every time with different words. `waitReasonKey`
 * compares text, so each new sentence restarted the series at streak 1 and
 * `wait_since` = now: neither cap ever fired and nobody was told.
 * The series clock now keeps running while the card is already waiting,
 * whatever the reason; the per-reason streak count stays as it was.
 *
 * @covers KANBAN-92
 */
import { test, expect, describe, beforeEach } from "bun:test";
import { Database } from "bun:sqlite";
import type { TaskService } from "./tasks";
import { freshDb, svc, PID } from "./tasks-test-db";
import { PARKED_WAITED_OUT, parseWaitUntil } from "../../shared/board";

const T0 = Date.parse("2026-11-12T09:00:00.000Z");
const ORA = 3_600_000;

describe("attesa riformulata", () => {
  let db: Database; let s: TaskService;
  const clock = { t: T0 };
  beforeEach(() => { clock.t = T0; db = freshDb(); s = svc(db, clock); });

  test("due ragioni diverse a 5 ore di distanza: la seconda di una macchina parcheggia", () => {
    const t = s.create({ projectId: PID, text: "C2 dopo C1", status: "todo" });
    s.claim({ taskId: t.id, cap: 5, maxAttempts: 2 });
    s.deferForWait({ taskId: t.id, reason: "C2 dipende da C1, aspetto che chiuda", minutes: 240, by: "claude", source: "machine" });
    expect(s.get(t.id)!.task.status).toBe("todo");

    clock.t += 5 * ORA;
    s.claim({ taskId: t.id, cap: 5, maxAttempts: 2 });
    s.deferForWait({ taskId: t.id, reason: "C1 (7e64f79d) non ancora chiusa", minutes: 480, by: "claude", source: "machine" });

    const after = s.get(t.id)!.task;
    expect(after.dispatchState).toBe(PARKED_WAITED_OUT);
    expect(after.status).toBe("backlog");
  });

  test("la stessa serie dichiarata da un agente resta in todo", () => {
    const t = s.create({ projectId: PID, text: "C2 dopo C1", status: "todo" });
    s.claim({ taskId: t.id, cap: 5, maxAttempts: 2 });
    s.deferForWait({ taskId: t.id, reason: "C2 dipende da C1, aspetto che chiuda", minutes: 240, by: "claude" });
    clock.t += 5 * ORA;
    s.claim({ taskId: t.id, cap: 5, maxAttempts: 2 });
    s.deferForWait({ taskId: t.id, reason: "C1 (7e64f79d) non ancora chiusa", minutes: 480, by: "claude" });
    const after = s.get(t.id)!.task;
    expect(after.status).toBe("todo");
    expect(after.dispatchState).toBe("waiting");
  });

  test("ragione nuova dentro il tetto: la serie tiene l'orologio, il conteggio riparte", () => {
    const t = s.create({ projectId: PID, text: "C2 dopo C1", status: "todo" });
    s.claim({ taskId: t.id, cap: 5, maxAttempts: 2 });
    s.deferForWait({ taskId: t.id, reason: "prima frase", minutes: 15, by: "claude" });
    const first = s.get(t.id)!.task.waitSince;

    clock.t += 1 * ORA;
    s.claim({ taskId: t.id, cap: 5, maxAttempts: 2 });
    s.deferForWait({ taskId: t.id, reason: "seconda frase, altre parole", minutes: 15, by: "claude" });

    const after = s.get(t.id)!.task;
    expect(after.dispatchState).toBe("waiting");
    expect(after.waitSince).toBe(first);
    expect(after.waitStreak).toBe(1);
  });
});

describe("attesa con data e ragione con numeri", () => {
  let db: Database; let s: TaskService;
  const clock = { t: Date.parse("2026-12-20T10:00:00.000Z") };
  beforeEach(() => { clock.t = Date.parse("2026-12-20T10:00:00.000Z"); db = freshDb(); s = svc(db, clock); });

  test("«ricontrollo dal 22/12»: una sola ripresa il 22/12", () => {
    const t = s.create({ projectId: PID, text: "attesa datata", status: "todo" });
    s.claim({ taskId: t.id, cap: 5, maxAttempts: 2 });
    s.deferForWait({ taskId: t.id, reason: "ricontrollo dal 22/12", minutes: 15, by: "claude" });
    expect(s.get(t.id)!.task.dispatchDeferredUntil).toBe("2026-12-22T00:00:00.000Z");
  });

  test("a far date is capped: the card does not sleep a year", () => {
    const t = s.create({ projectId: PID, text: "data lontana", status: "todo" });
    s.claim({ taskId: t.id, cap: 5, maxAttempts: 2 });
    s.deferForWait({ taskId: t.id, reason: "ricontrollo dal 7/01", minutes: 15, by: "claude" });
    expect(s.get(t.id)!.task.dispatchDeferredUntil).toBe("2027-01-03T10:00:00.000Z");
  });

  test("date e numeri non cambiano la chiave: la serie continua e parcheggia", () => {
    const t = s.create({ projectId: PID, text: "picomatch", status: "todo" });
    for (let i = 0; i < 8; i++) {
      s.claim({ taskId: t.id, cap: 5, maxAttempts: 2 });
      s.deferForWait({ taskId: t.id, reason: `Oggi è il ${10 + i}/12, picomatch 4.0.8 non uscito (${i} attese)`, minutes: 15, by: "claude" });
      clock.t += 25 * 3600_000;
      db.prepare("UPDATE tasks SET dispatch_deferred_until = NULL WHERE id = ?").run(t.id);
      if (s.get(t.id)!.task.dispatchState === PARKED_WAITED_OUT) break;
    }
    expect(s.get(t.id)!.task.dispatchState).toBe(PARKED_WAITED_OUT);
  });
});

describe("parseWaitUntil", () => {
  const now = Date.UTC(2026, 11, 20, 12);
  test("a year-less date already past means the next year", () => {
    expect(parseWaitUntil("ricontrollo dal 7/01", now)).toBe(Date.UTC(2027, 0, 7));
  });
  test("a year-less date that just passed is ignored, not read as next year", () => {
    expect(parseWaitUntil("ricontrollo dal 22/12", Date.UTC(2026, 11, 22, 9))).toBeNull();
    expect(parseWaitUntil("fino al 19/12", now)).toBeNull();
  });
  test("a future year-less date stays in the current year", () => {
    expect(parseWaitUntil("ricontrollo dal 22/12", now)).toBe(Date.UTC(2026, 11, 22));
  });
  test("a version after a preposition is not a date", () => {
    expect(parseWaitUntil("passa al 4.8", now)).toBeNull();
    expect(parseWaitUntil("riprovo dal 4.0.8", now)).toBeNull();
    expect(parseWaitUntil("aspetto fino al 2.12", now)).toBeNull();
  });
  test("a dotted date with a four-digit year still reads as a date", () => {
    expect(parseWaitUntil("fino al 22.12.2026", now)).toBe(Date.UTC(2026, 11, 22));
  });
  test("an explicit past year is ignored", () => {
    expect(parseWaitUntil("fino al 7/01/2026", now)).toBeNull();
  });
});
