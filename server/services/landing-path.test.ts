/**
 * @covers LAND-16
 */
import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { findStalledCards, landingPathReport, lastApprovalAt, rank, type GithubQueue } from "./landing-path";

const T0 = Date.parse("2026-12-10T10:00:00Z");
const at = (min: number) => new Date(T0 + min * 60_000).toISOString();

function makeDb(): Database {
  const db = new Database(":memory:");
  db.run("CREATE TABLE activity_log (id TEXT, timestamp TEXT, category TEXT, title TEXT, entity_id TEXT)");
  db.run("CREATE TABLE task_comments (task_id TEXT, content TEXT, created_at TEXT)");
  db.run("CREATE TABLE tasks (id TEXT, project_id TEXT, archived INTEGER DEFAULT 0, stage TEXT, land_intent TEXT, land_intent_at TEXT, human_ask TEXT)");
  return db;
}
const ev = (db: Database, id: string, title: string, min: number) =>
  db.run("INSERT INTO activity_log VALUES (?, ?, 'landing-path', ?, ?)", [crypto.randomUUID(), at(min), title, id]);

describe("landingPathReport", () => {
  test("median, p90 and the longest wait with its cause", () => {
    const db = makeDb();
    for (const [id, m] of [["a", 10], ["b", 20], ["c", 600]] as const) { ev(db, id, "ci_green", 0); ev(db, id, "landed", m); }
    db.run("INSERT INTO task_comments VALUES ('c', 'Rimessa in coda dopo il rosso\nsecond line', ?)", [at(5)]);
    const r = landingPathReport(db, T0 + 24 * 60 * 60_000, 7);
    expect(r.cards).toBe(3);
    expect(r.medianMinutes).toBe(20);
    expect(r.p90Minutes).toBe(600);
    expect(r.longest[0]).toMatchObject({ taskId: "c", minutes: 600, longestWaitMinutes: 595, cause: "dopo «Rimessa in coda dopo il rosso»" });
  });

  test("a card landed outside the window, or never green, is not counted", () => {
    const db = makeDb();
    ev(db, "old", "ci_green", -20 * 24 * 60); ev(db, "old", "landed", -20 * 24 * 60 + 5);
    ev(db, "nogreen", "landed", 3);
    expect(landingPathReport(db, T0 + 60_000, 7).cards).toBe(0);
    expect(rank([], 0.5)).toBeNull();
  });
});

describe("findStalledCards", () => {
  test("a CI-phase card silent for 60 minutes yields the alarm with its cause", async () => {
    const db = makeDb();
    db.run("INSERT INTO tasks (id, project_id, stage, land_intent, land_intent_at) VALUES ('s', 'p', 'ci', 'auto', ?)", [at(0)]);
    db.run("INSERT INTO task_comments VALUES ('s', 'Fase CI: la misuro', ?)", [at(1)]);
    expect(await findStalledCards(db, T0 + 59 * 60_000, () => true)).toEqual([]);
    const [c] = await findStalledCards(db, T0 + 62 * 60_000, () => false);
    expect(c).toMatchObject({ taskId: "s", projectId: "p", silentMinutes: 61 });
    expect(c!.cause).toContain("non è più in coda");
    expect(c!.cause).toContain("Fase CI: la misuro");
  });

  test("a card already raised, or outside the phase, is left alone", async () => {
    const db = makeDb();
    db.run("INSERT INTO tasks (id, project_id, stage, land_intent, land_intent_at, human_ask) VALUES ('r', 'p', 'ci', 'auto', ?, 'x')", [at(0)]);
    db.run("INSERT INTO tasks (id, project_id, stage, land_intent, land_intent_at) VALUES ('n', 'p', NULL, 'auto', ?)", [at(0)]);
    expect(await findStalledCards(db, T0 + 600 * 60_000, () => true)).toEqual([]);
  });

  const silentCard = () => {
    const db = makeDb();
    db.run("INSERT INTO tasks (id, project_id, stage, land_intent, land_intent_at) VALUES ('s', 'p', 'ci', 'auto', ?)", [at(0)]);
    return db;
  };
  const stalledWith = async (github: GithubQueue, onServer: boolean) =>
    (await findStalledCards(silentCard(), T0 + 90 * 60_000, () => onServer, async () => github)).map((c) => c.cause);

  test("a card in GitHub's merge queue is not stalled", async () => {
    expect(await stalledWith("queued", false)).toEqual([]);
  });

  test("a silent GitHub never makes a lost queue; a card the server holds still alarms", async () => {
    expect(await stalledWith("unknown", false)).toEqual([]);
    expect((await stalledWith("unknown", true))[0]).toContain("è in coda e non avanza");
  });

  test("a card in neither queue alarms", async () => {
    expect((await stalledWith("out", false))[0]).toContain("coda persa");
  });

  test("a question written while GitHub was answering is not written over", async () => {
    const db = silentCard();
    const found = await findStalledCards(db, T0 + 90 * 60_000, () => false, async () => {
      db.run("UPDATE tasks SET human_ask = 'x' WHERE id = 's'");
      return "out";
    });
    expect(found).toEqual([]);
  });
});

describe("lastApprovalAt", () => {
  test("no event is null, the newest approval wins, an entered mark does not count", () => {
    const db = new Database(":memory:");
    db.run("CREATE TABLE activity_log (id TEXT, timestamp TEXT, category TEXT, title TEXT, entity_type TEXT, entity_id TEXT)");
    const put = (id: string, title: string, min: number) =>
      db.run("INSERT INTO activity_log VALUES (?, ?, 'landing-path', ?, 'task', ?)", [crypto.randomUUID(), at(min), title, id]);
    expect(lastApprovalAt(db, "a")).toBeNull();
    put("a", "entered", 30);
    expect(lastApprovalAt(db, "a")).toBeNull();
    put("a", "approved", 5);
    put("a", "approved", 12);
    put("b", "approved", 99);
    expect(lastApprovalAt(db, "a")).toBe(at(12));
  });
});
