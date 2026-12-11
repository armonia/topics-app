/**
 * @covers TOPIC-DONE-01
 */
import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { DEFAULT_FINISHED_PHRASES, parsePhrases, pickFinished, saysFinished, sweepFinishedSessions } from "./finished-session-archive";
import { resolveFinishedSessionPhrases } from "./attention-settings";

const P = parsePhrases("you can close it, all done here");
const NOW = Date.parse("2026-12-06T12:00:00Z");

describe("saysFinished", () => {
  test("matches a phrase, case-insensitive", () => { expect(saysFinished("All done. You can close it.", P)).toBe(true); });
  test("a phrase in the middle of a sentence does not count", () => {
    expect(saysFinished("Do not you can close it yet", P)).toBe(false);
    expect(saysFinished("not all done here", P)).toBe(false);
  });
});

describe("saysFinished, the verifier's cases (card 5bf179ea)", () => {
  const IT = parsePhrases("puoi chiuderla");
  test("«Puoi chiuderla.» closing a report counts", () => {
    expect(saysFinished("Fatto: PR verde, test 12/12.\n\nPuoi chiuderla.", IT)).toBe(true);
    expect(saysFinished("**Puoi chiuderla**", IT)).toBe(true);
  });
  test("a condition in the same sentence does not count", () => {
    expect(saysFinished("Non ancora: puoi chiuderla quando la CI è verde", IT)).toBe(false);
    expect(saysFinished("Puoi chiuderla appena la CI è verde.", IT)).toBe(false);
    expect(saysFinished("You can close it after the deploy.", P)).toBe(false);
  });
  test("a quoted phrase does not count", () => {
    expect(saysFinished("\"Puoi chiuderla.\"", IT)).toBe(false);
    expect(saysFinished("Scrivo «puoi chiuderla» solo a fine lavoro.", IT)).toBe(false);
  });
  test("a question does not count", () => { expect(saysFinished("Tutto fatto. Puoi chiuderla?", IT)).toBe(false); });
  test("«non chiuderla» anywhere vetoes the message", () => {
    expect(saysFinished("non chiuderla: aspetta X", IT)).toBe(false);
    expect(saysFinished("Non chiuderla: aspetta la CI.\nPuoi chiuderla.", IT)).toBe(false);
  });
  test("no phrases = never", () => { expect(saysFinished("you can close it", [])).toBe(false); });
});

describe("pickFinished", () => {
  const c = (topicId: string, at: string) => ({ topicId, lastText: "ok. you can close it", lastAt: at });
  test("waits for the idle time", () => {
    expect(pickFinished([c("a", "2026-12-06T11:50:00Z"), c("b", "2026-12-06T11:00:00Z")], P, NOW)).toEqual(["b"]);
  });
  test("empty phrases archive nothing", () => { expect(pickFinished([c("b", "2026-12-06T11:00:00Z")], [], NOW)).toEqual([]); });
});

describe("sweepFinishedSessions on a real db", () => {
  function setup() {
    const db = new Database(":memory:");
    db.exec(`CREATE TABLE topics (id TEXT, session_key TEXT, archived INTEGER);
      CREATE TABLE messages (session_key TEXT, role TEXT, content TEXT, timestamp TEXT, sort_order INTEGER);`);
    const topic = (id: string, msgs: Array<[string, string, string]>) => {
      db.run("INSERT INTO topics VALUES (?, ?, 0)", [id, `k-${id}`]);
      msgs.forEach(([role, content, ts], i) => db.run("INSERT INTO messages VALUES (?,?,?,?,?)", [`k-${id}`, role, content, ts, i]));
    };
    topic("done", [["user", "x", "2026-12-06T10:00:00Z"], ["assistant", "Ok. You can close it", "2026-12-06T10:01:00Z"]]);
    topic("continued", [["assistant", "you can close it", "2026-12-06T10:00:00Z"], ["user", "wait, one more", "2026-12-06T10:05:00Z"]]);
    topic("fresh", [["assistant", "you can close it", "2026-12-06T11:59:00Z"]]);
    return db;
  }
  const idle = () => false;
  test("archives only the quiet finished one", () => {
    const archived: string[] = [];
    const done = sweepFinishedSessions({ db: setup(), phrases: () => P, archive: (id) => archived.push(id), isLive: idle, now: () => NOW });
    expect(done).toEqual(["done"]);
    expect(archived).toEqual(["done"]);
  });
  test("setting off archives nothing", () => {
    expect(sweepFinishedSessions({ db: setup(), phrases: () => [], archive: () => { throw new Error("no"); }, isLive: idle, now: () => NOW })).toEqual([]);
  });
  test("a background task started after the phrase is not stopped", () => {
    const bgStartedAt = Date.parse("2026-12-06T10:30:00Z");
    const archived: string[] = [];
    const isLive = (sk: string, since: number) => sk === "k-done" && bgStartedAt >= since;
    expect(sweepFinishedSessions({ db: setup(), phrases: () => P, archive: (id) => archived.push(id), isLive, now: () => NOW })).toEqual([]);
    expect(archived).toEqual([]);
  });
  test("a turn in progress holds the archive, and the next pass takes it once it ends", () => {
    let turn = true;
    const asked: Array<[string, number]> = [];
    const isLive = (sk: string, since: number) => { asked.push([sk, since]); return turn; };
    const run = () => sweepFinishedSessions({ db: setup(), phrases: () => P, archive: () => {}, isLive, now: () => NOW });
    expect(run()).toEqual([]);
    expect(asked).toEqual([["k-done", Date.parse("2026-12-06T10:01:00Z")]]);
    turn = false;
    expect(run()).toEqual(["done"]);
  });
});

describe("resolveFinishedSessionPhrases", () => {
  const phrasesFor = (v: string | null) => resolveFinishedSessionPhrases({ finishedSessionPhrases: v } as never);
  test("unset = the built-in defaults, so the sweep runs on a fresh install", () => {
    expect(phrasesFor(null)).toEqual([...DEFAULT_FINISHED_PHRASES]);
    expect(saysFinished("All done. You can close this.", phrasesFor(null))).toBe(true);
  });
  test("`off` turns it off, a custom list replaces the defaults", () => {
    expect(phrasesFor("off")).toEqual([]);
    expect(phrasesFor("Ship it\nwrapped up")).toEqual(["ship it", "wrapped up"]);
  });
});
