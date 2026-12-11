/**
 * @covers TOPIC-DONE-01
 */
import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DEFAULT_FINISHED_PHRASES, parsePhrases, pickFinished, saysFinished, sessionIsLive, sweepFinishedSessions, type LiveProbes } from "./finished-session-archive";
import { resolveFinishedSessionPhrases } from "./attention-settings";

const P = parsePhrases("you can close it, all done here");
const NOW = Date.parse("2026-12-06T12:00:00Z");

describe("saysFinished", () => {
  test("matches a phrase, case-insensitive", () => { expect(saysFinished("All done. You can close it.", P)).toBe(true); });
  test("a phrase in the middle of a sentence does not count", () => {
    expect(saysFinished("Do not you can close it yet", P)).toBe(false);
  });
});

describe("saysFinished, the verifiers' cases (card 5bf179ea)", () => {
  const IT = parsePhrases("puoi chiuderla");
  const yes = (t: string) => expect(saysFinished(t, IT)).toBe(true);
  const no = (t: string) => expect(saysFinished(t, IT)).toBe(false);
  test("the phrase ending its sentence counts, whatever stands before it", () => {
    yes("Fatto: PR verde, test 12/12.\n\nPuoi chiuderla.");
    yes("Tutto consegnato: puoi chiuderla.");
    yes("Sessione: puoi chiuderla.");
    yes("**Puoi chiuderla**");
    yes("Fatto, puoi chiuderla. È chiaro?");
  });
  test("a phrase wrapped across a line counts", () => { yes("Puoi\nchiuderla."); });
  test("anything but a period, an exclamation mark or the line end after it does not count", () => {
    no("Puoi chiuderla solo a CI verde.");
    no("Puoi chiuderla: manca la CI.");
    no("Puoi chiuderla, ma prima la CI.");
    no("Puoi chiuderla dopodomani.");
    no("Non ancora: puoi chiuderla quando la CI è verde");
  });
  test("a phrase inside a code block does not count", () => { no("```\npuoi chiuderla\n```"); });
  test("a phrase inside inline code does not count", () => { no("Il controllo cerca `puoi chiuderla.` nel testo"); });
  test("a condition before it in the same sentence does not count", () => {
    no("Se l'obiettivo è la v2, puoi chiuderla.");
    expect(saysFinished("Once CI is green, you can close it.", P)).toBe(false);
  });
  test("a quoted phrase does not count", () => { no("Scrivo sempre: «puoi chiuderla.»"); });
  test("a question does not count", () => { no("Tutto fatto. Puoi chiuderla?"); });
  test("«non chiuderla» or «non puoi chiuderla» anywhere vetoes the message", () => {
    no("non chiuderla: aspetta X");
    no("Non chiuderla: aspetta la CI.\nPuoi chiuderla.");
    no("Non puoi chiuderla.");
  });
  test("no phrases = never", () => { expect(saysFinished("you can close it", [])).toBe(false); });
});

describe("saysFinished on 100 real closing messages, hand labelled and anonymised", () => {
  const corpus = JSON.parse(readFileSync(join(import.meta.dir, "finished-session-archive.corpus.fixture.json"), "utf8")) as Array<{ text: string; done: boolean }>;
  const phrases = [...DEFAULT_FINISHED_PHRASES];
  test("no false positive, false negatives under 5%", () => {
    const fp = corpus.filter((c) => !c.done && saysFinished(c.text, phrases)).map((c) => c.text);
    const fn = corpus.filter((c) => c.done && !saysFinished(c.text, phrases)).length;
    expect(corpus.length).toBe(100);
    expect(fp).toEqual([]);
    expect(fn).toBeLessThan(5);
  });
});

describe("sessionIsLive", () => {
  const SINCE = Date.parse("2026-12-06T10:00:00Z");
  const quiet: LiveProbes = { turnRunning: () => false, cliBackground: () => false, childAgentRunning: () => false, commandStarts: () => [] };
  test("a quiet session is not live", () => { expect(sessionIsLive(quiet, "k", SINCE)).toBe(false); });
  test("a turn in progress", () => { expect(sessionIsLive({ ...quiet, turnRunning: () => true }, "k", SINCE)).toBe(true); });
  test("a CLI background task", () => { expect(sessionIsLive({ ...quiet, cliBackground: () => true }, "k", SINCE)).toBe(true); });
  test("a child agent", () => { expect(sessionIsLive({ ...quiet, childAgentRunning: () => true }, "k", SINCE)).toBe(true); });
  test("a command started after the phrase, not one started before", () => {
    expect(sessionIsLive({ ...quiet, commandStarts: () => [SINCE + 60_000] }, "k", SINCE)).toBe(true);
    expect(sessionIsLive({ ...quiet, commandStarts: () => [SINCE - 60_000] }, "k", SINCE)).toBe(false);
  });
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
