/**
 * @covers TOPIC-DONE-01
 */
import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DEFAULT_FINISHED_PHRASES, hasOpenTodos, parsePhrases, lastAssistantMessages, pickFinished, saysFinished, sessionIsLive, sweepFinishedSessions, type LiveProbes } from "./finished-session-archive";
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
  test("a question after the phrase vetoes it", () => { no("Fatto, puoi chiuderla. È chiaro?"); });
  test("a question anywhere in the message vetoes it (topic ca8f98b1, anonymised)", () => {
    no("Ho chiuso l'obiettivo: il difetto è corretto e provato.\n\n**Ti chiedo una conferma:** l'utente parlava anche del mouse. Ho inteso che fosse la chiusura col bottone: giusto?\n\nCommit e push restano a chi mi ha lanciato. Puoi chiuderla.");
  });
  test("a question mark inside a bare URL does not veto", () => { yes("Pubblicato: https://ex.com/p?a=b\n\nPuoi chiuderla."); });
  test("a question mark inside a markdown link does not veto", () => { yes("Pubblicato: [la pagina](https://ex.com/p?a=b).\n\nPuoi chiuderla."); });
  test("a question mark inside code does not veto", () => { yes("Ho tolto `DELETE /api/queue?id=x` dalla coda.\n\nPuoi chiuderla."); });
  test("a choice still open vetoes it", () => {
    no("Puoi chiuderla.\n\n**Da decidere**\n1. Tenere le emoji.");
    no("Consiglio la 1.\n\nok / ok ma 2 no\n\nPuoi chiuderla.");
  });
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
  const quiet: LiveProbes = { turnRunning: () => false, cliBackground: () => false, childAgent: () => false, commandRunning: () => false, openTodos: () => false };
  test("a quiet session is not live", () => { expect(sessionIsLive(quiet, "k")).toBe(false); });
  test("a turn in progress", () => { expect(sessionIsLive({ ...quiet, turnRunning: () => true }, "k")).toBe(true); });
  test("a CLI background task not concluded", () => { expect(sessionIsLive({ ...quiet, cliBackground: () => true }, "k")).toBe(true); });
  test("a child agent not concluded", () => { expect(sessionIsLive({ ...quiet, childAgent: () => true }, "k")).toBe(true); });
  test("a command still on, even one started before the phrase", () => { expect(sessionIsLive({ ...quiet, commandRunning: () => true }, "k")).toBe(true); });
  test("open todos", () => { expect(sessionIsLive({ ...quiet, openTodos: () => true }, "k")).toBe(true); });
});

describe("hasOpenTodos on a real db", () => {
  const db = new Database(":memory:");
  db.exec("CREATE TABLE messages (session_key TEXT, role TEXT, content TEXT, timestamp TEXT, sort_order INTEGER, tool_calls TEXT)");
  const todo = (sk: string, order: number, statuses: string[]) => db.run("INSERT INTO messages VALUES (?, 'assistant', '', '2026-12-06T10:00:00Z', ?, ?)",
    [sk, order, JSON.stringify([{ name: "TodoWrite", args: { todos: statuses.map((status, i) => ({ content: `t${i}`, status, activeForm: `t${i}` })) } }])]);
  todo("open", 0, ["completed", "in_progress"]);
  todo("pending", 0, ["pending"]);
  todo("closed", 0, ["pending"]); todo("closed", 1, ["completed", "completed"]);
  test("the latest list decides", () => {
    expect(hasOpenTodos(db, "open")).toBe(true);
    expect(hasOpenTodos(db, "pending")).toBe(true);
    expect(hasOpenTodos(db, "closed")).toBe(false);
    expect(hasOpenTodos(db, "none")).toBe(false);
  });
});

/* The query this replaced, kept verbatim to prove the new one returns the same rows. */
const OLD_LAST_ASSISTANT = `SELECT t.id AS topicId, t.session_key AS sessionKey, m.content AS lastText, m.timestamp AS lastAt
       FROM topics t JOIN messages m ON m.session_key = t.session_key
      WHERE t.archived = 0 AND m.role = 'assistant'
        AND NOT EXISTS (SELECT 1 FROM messages n WHERE n.session_key = m.session_key
              AND (n.sort_order > m.sort_order OR (n.sort_order = m.sort_order AND n.rowid <> m.rowid
                AND (n.timestamp IS NULL OR n.timestamp > m.timestamp OR (n.timestamp = m.timestamp AND n.rowid > m.rowid)))))`;

describe("lastAssistantMessages matches the old NOT EXISTS query", () => {
  const db = new Database(":memory:");
  db.exec("CREATE TABLE topics (id TEXT, session_key TEXT, archived INTEGER)");
  db.exec("CREATE TABLE messages (session_key TEXT, role TEXT, content TEXT, timestamp TEXT, sort_order INTEGER)");
  db.exec("CREATE INDEX idx_messages_session_order ON messages(session_key, sort_order)");
  const topic = (id: string, archived = 0) => db.run("INSERT INTO topics VALUES (?, ?, ?)", [id, `k-${id}`, archived]);
  const msg = (id: string, role: string, order: number, ts: string | null, text = `${id}-${order}`) =>
    db.run("INSERT INTO messages VALUES (?, ?, ?, ?, ?)", [`k-${id}`, role, text, ts, order]);
  topic("plain"); msg("plain", "user", 0, "2026-12-06T10:00:00Z"); msg("plain", "assistant", 1, "2026-12-06T10:01:00Z", "done");
  topic("userLast"); msg("userLast", "assistant", 0, "2026-12-06T10:00:00Z"); msg("userLast", "user", 1, "2026-12-06T10:01:00Z");
  topic("empty");
  topic("archived", 1); msg("archived", "assistant", 0, "2026-12-06T10:00:00Z");
  // Equal sort_order: the later timestamp wins, whatever the insert order.
  topic("tieTs"); msg("tieTs", "assistant", 2, "2026-12-06T10:05:00Z", "later"); msg("tieTs", "user", 2, "2026-12-06T10:01:00Z");
  topic("tieTsUser"); msg("tieTsUser", "user", 2, "2026-12-06T10:05:00Z"); msg("tieTsUser", "assistant", 2, "2026-12-06T10:01:00Z");
  // Equal sort_order and timestamp: the later rowid wins.
  topic("tieRow"); msg("tieRow", "user", 3, "2026-12-06T10:00:00Z"); msg("tieRow", "assistant", 3, "2026-12-06T10:00:00Z", "row");
  // A NULL timestamp beats a dated one at equal sort_order.
  topic("tieNull"); msg("tieNull", "assistant", 1, null, "nullts"); msg("tieNull", "user", 1, "2026-12-06T10:00:00Z");
  const sorted = <T extends { topicId: string }>(r: T[]) => [...r].sort((a, b) => a.topicId.localeCompare(b.topicId));

  test("same rows as the old query on the edge cases", () => {
    const old = (db.query(OLD_LAST_ASSISTANT).all() as Array<{ topicId: string; sessionKey: string; lastText: string | null; lastAt: string | null }>)
      .map((r) => ({ topicId: r.topicId, sessionKey: r.sessionKey, lastText: r.lastText ?? "", lastAt: r.lastAt ?? "" }));
    const now = lastAssistantMessages(db);
    expect(sorted(now)).toEqual(sorted(old));
    expect(sorted(now).map((r) => `${r.topicId}:${r.lastText}`)).toEqual(["plain:done", "tieNull:nullts", "tieRow:row", "tieTs:later"]);
  });

  test("probes the (session_key, sort_order) index, no full scan of messages", () => {
    const plan = (db.query(`EXPLAIN QUERY PLAN SELECT t.id FROM topics t JOIN messages m ON m.rowid = (
        SELECT n.rowid FROM messages n WHERE n.session_key = t.session_key
           AND n.sort_order = (SELECT MAX(x.sort_order) FROM messages x WHERE x.session_key = t.session_key)
         ORDER BY n.timestamp IS NULL DESC, n.timestamp DESC, n.rowid DESC LIMIT 1)
      WHERE t.archived = 0 AND m.role = 'assistant'`).all() as Array<{ detail: string }>).map((r) => r.detail);
    expect(plan.some((d) => d.includes("idx_messages_session_order"))).toBe(true);
    expect(plan.some((d) => /^SCAN (n|m|x)\b/.test(d))).toBe(false);
    expect(plan.some((d) => d.includes("COVERING INDEX idx_messages_session_order"))).toBe(true);
  });
});

describe("pickFinished", () => {
  const c = (topicId: string, at: string) => ({ topicId, sessionKey: `k-${topicId}`, lastText: "ok. you can close it", lastAt: at });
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
  test("live work holds the archive and is never stopped; the next pass takes it once it ends", () => {
    let live = true;
    const archived: string[] = [];
    const asked: string[] = [];
    const run = () => sweepFinishedSessions({ db: setup(), phrases: () => P, archive: (id) => archived.push(id), isLive: (sk) => { asked.push(sk); return live; }, now: () => NOW });
    expect(run()).toEqual([]);
    expect(archived).toEqual([]);
    expect(asked).toEqual(["k-done"]);
    live = false;
    expect(run()).toEqual(["done"]);
  });
  test("any event after the phrase restarts the wait: a command notice, a child-agent result, an undated row", () => {
    const db = setup();
    const after = (id: string, role: string, content: string, ts: string | null) => {
      db.run("INSERT INTO topics VALUES (?, ?, 0)", [id, `k-${id}`]);
      db.run("INSERT INTO messages VALUES (?,?,?,?,?)", [`k-${id}`, "assistant", "Ok. You can close it", "2026-12-06T10:01:00Z", 0]);
      db.run("INSERT INTO messages VALUES (?,?,?,?,?)", [`k-${id}`, role, content, ts, 0]);
    };
    after("notice", "system", "Command build finished", "2026-12-06T10:05:00Z");
    after("child", "user", "Sub-agent result: done", "2026-12-06T10:06:00Z");
    after("undated", "system", "event", null);
    expect(sweepFinishedSessions({ db, phrases: () => P, archive: () => {}, isLive: idle, now: () => NOW })).toEqual(["done"]);
  });
  test("an undated closing message counts as new and waits", () => {
    expect(pickFinished([{ topicId: "x", sessionKey: "k", lastText: "Ok. You can close it", lastAt: "" }], P, NOW)).toEqual([]);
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
