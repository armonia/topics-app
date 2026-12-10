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
  test("a negated phrase does not count", () => {
    expect(saysFinished("Do not you can close it yet", P)).toBe(false);
    expect(saysFinished("not all done here", P)).toBe(false);
  });
  test("no phrases = never", () => { expect(saysFinished("you can close it", [])).toBe(false); });
});

describe("pickFinished", () => {
  const c = (topicId: string, at: string) => ({ topicId, lastText: "ok, you can close it", lastAt: at });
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
    topic("done", [["user", "x", "2026-12-06T10:00:00Z"], ["assistant", "ok, You can close it", "2026-12-06T10:01:00Z"]]);
    topic("continued", [["assistant", "you can close it", "2026-12-06T10:00:00Z"], ["user", "wait, one more", "2026-12-06T10:05:00Z"]]);
    topic("fresh", [["assistant", "you can close it", "2026-12-06T11:59:00Z"]]);
    return db;
  }
  test("archives only the quiet finished one", () => {
    const archived: string[] = [];
    const done = sweepFinishedSessions({ db: setup(), phrases: () => P, archive: (id) => archived.push(id), now: () => NOW });
    expect(done).toEqual(["done"]);
    expect(archived).toEqual(["done"]);
  });
  test("setting off archives nothing", () => {
    expect(sweepFinishedSessions({ db: setup(), phrases: () => [], archive: () => { throw new Error("no"); }, now: () => NOW })).toEqual([]);
  });
});

describe("resolveFinishedSessionPhrases", () => {
  const phrasesFor = (v: string | null) => resolveFinishedSessionPhrases({ finishedSessionPhrases: v } as never);
  test("unset = the built-in defaults, so the sweep runs on a fresh install", () => {
    expect(phrasesFor(null)).toEqual([...DEFAULT_FINISHED_PHRASES]);
    expect(saysFinished("All done, you can close this.", phrasesFor(null))).toBe(true);
  });
  test("`off` turns it off, a custom list replaces the defaults", () => {
    expect(phrasesFor("off")).toEqual([]);
    expect(phrasesFor("Ship it\nwrapped up")).toEqual(["ship it", "wrapped up"]);
  });
});
