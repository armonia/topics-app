/**
 * @covers TOPIC-DONE-01
 */
import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runGit } from "../../scripts/lib/git/run-git";
import { hasOpenTodos, LAST_ASSISTANT_SQL, lastAssistantMessages, pickFinished, sessionIsLive, sessionsWithUnsavedWork, sweepFinishedSessions, type ArchiveVerdict, type LiveProbes } from "./finished-session-archive";
import { DEFAULT_CLOSE_PHRASES, parsePhrases, readClosePhrase } from "../../shared/close-phrase";
import { resolveFinishedSessionPhrases } from "./attention-settings";

const P = parsePhrases("you can close it, all done here");
const NOW = Date.parse("2026-12-06T12:00:00Z");
/** The verdict of each chat with nothing pending: said, or not, by its last message. */
const verdictsOf = (db: Database) => new Map(lastAssistantMessages(db).map((c): [string, ArchiveVerdict] =>
  [c.topicId, { archivable: readClosePhrase(c.lastText, P).verdict === "closable" }]));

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
  db.exec("CREATE TABLE messages (session_key TEXT, role TEXT, content TEXT, timestamp TEXT, sort_order INTEGER, blocks TEXT)");
  db.exec("CREATE INDEX idx_messages_session_order ON messages(session_key, sort_order)");
  const topic = (id: string, archived = 0) => db.run("INSERT INTO topics VALUES (?, ?, ?)", [id, `k-${id}`, archived]);
  const msg = (id: string, role: string, order: number, ts: string | null, text = `${id}-${order}`) =>
    db.run("INSERT INTO messages (session_key, role, content, timestamp, sort_order) VALUES (?, ?, ?, ?, ?)", [`k-${id}`, role, text, ts, order]);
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

  test("probes the (session_key, sort_order) index, never scans messages", () => {
    const plan = (db.query(`EXPLAIN QUERY PLAN ${LAST_ASSISTANT_SQL}`).all() as Array<{ detail: string }>).map((r) => r.detail);
    expect(plan.some((d) => d.includes("SEARCH n USING INDEX idx_messages_session_order (session_key=? AND sort_order=?)"))).toBe(true);
    expect(plan.some((d) => d.includes("SEARCH x USING INDEX idx_messages_session_order (session_key=?)"))).toBe(true);
    // Sorting a whole session per topic is what made the first fix 63 ms.
    expect(plan.some((d) => d.includes("LAST 3 TERMS"))).toBe(false);
    expect(plan.some((d) => /^SCAN (n|m)\b/.test(d))).toBe(false);
  });
});

describe("pickFinished", () => {
  const c = (topicId: string, at: string) => ({ topicId, sessionKey: `k-${topicId}`, lastText: "ok. you can close it", lastAt: at });
  const said = (...ids: string[]) => new Map(ids.map((id): [string, ArchiveVerdict] => [id, { archivable: true }]));
  test("waits for the idle time", () => {
    expect(pickFinished([c("a", "2026-12-06T11:50:00Z"), c("b", "2026-12-06T11:00:00Z")], said("a", "b"), NOW)).toEqual(["b"]);
  });
  test("a chat its verdict holds, or with none, stays (which ones: `close-state/service.test.ts`)", () => {
    const old = [c("held", "2026-12-06T11:00:00Z"), c("unknown", "2026-12-06T11:00:00Z")];
    expect(pickFinished(old, new Map<string, ArchiveVerdict>([["held", { archivable: false }]]), NOW)).toEqual([]);
  });
});

describe("sweepFinishedSessions on a real db", () => {
  function setup() {
    const db = new Database(":memory:");
    db.exec(`CREATE TABLE topics (id TEXT, session_key TEXT, archived INTEGER);
      CREATE TABLE messages (session_key TEXT, role TEXT, content TEXT, timestamp TEXT, sort_order INTEGER, blocks TEXT);`);
    const topic = (id: string, msgs: Array<[string, string, string]>) => {
      db.run("INSERT INTO topics VALUES (?, ?, 0)", [id, `k-${id}`]);
      msgs.forEach(([role, content, ts], i) => db.run("INSERT INTO messages (session_key, role, content, timestamp, sort_order) VALUES (?,?,?,?,?)", [`k-${id}`, role, content, ts, i]));
    };
    topic("done", [["user", "x", "2026-12-06T10:00:00Z"], ["assistant", "Ok. You can close it", "2026-12-06T10:01:00Z"]]);
    topic("continued", [["assistant", "you can close it", "2026-12-06T10:00:00Z"], ["user", "wait, one more", "2026-12-06T10:05:00Z"]]);
    topic("fresh", [["assistant", "you can close it", "2026-12-06T11:59:00Z"]]);
    return db;
  }
  const idle = () => false;
  test("archives only the quiet finished one", () => {
    const archived: string[] = [];
    const db = setup();
    const done = sweepFinishedSessions({ db, verdicts: () => verdictsOf(db), phrases: () => P, archive: (id) => archived.push(id), isLive: idle, now: () => NOW });
    expect(done).toEqual(["done"]);
    expect(archived).toEqual(["done"]);
  });
  test("setting off archives nothing", () => {
    const db = setup();
    expect(sweepFinishedSessions({ db, verdicts: () => verdictsOf(db), phrases: () => [], archive: () => { throw new Error("no"); }, isLive: idle, now: () => NOW })).toEqual([]);
  });
  test("live work holds the archive and is never stopped; the next pass takes it once it ends", () => {
    let live = true;
    const archived: string[] = [];
    const asked: string[] = [];
    const db = setup();
    const run = () => sweepFinishedSessions({ db, verdicts: () => verdictsOf(db), phrases: () => P, archive: (id) => archived.push(id), isLive: (sk) => { asked.push(sk); return live; }, now: () => NOW });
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
      db.run("INSERT INTO messages (session_key, role, content, timestamp, sort_order) VALUES (?,?,?,?,?)", [`k-${id}`, "assistant", "Ok. You can close it", "2026-12-06T10:01:00Z", 0]);
      db.run("INSERT INTO messages (session_key, role, content, timestamp, sort_order) VALUES (?,?,?,?,?)", [`k-${id}`, role, content, ts, 0]);
    };
    after("notice", "system", "Command build finished", "2026-12-06T10:05:00Z");
    after("child", "user", "Sub-agent result: done", "2026-12-06T10:06:00Z");
    after("undated", "system", "event", null);
    expect(sweepFinishedSessions({ db, verdicts: () => verdictsOf(db), phrases: () => P, archive: () => {}, isLive: idle, now: () => NOW })).toEqual(["done"]);
  });
  test("an undated closing message counts as new and waits", () => {
    expect(pickFinished([{ topicId: "x", sessionKey: "k", lastText: "Ok. You can close it", lastAt: "" }], new Map([["x", { archivable: true }]]), NOW)).toEqual([]);
  });
});

describe("resolveFinishedSessionPhrases", () => {
  const phrasesFor = (v: string | null) => resolveFinishedSessionPhrases({ finishedSessionPhrases: v } as never);
  test("unset = the built-in defaults, so the sweep runs on a fresh install", () => {
    expect(phrasesFor(null)).toEqual([...DEFAULT_CLOSE_PHRASES]);
    expect(readClosePhrase("All done. You can close this.", phrasesFor(null)).verdict).toBe("closable");
  });
  test("`off` turns it off, a custom list replaces the defaults", () => {
    expect(phrasesFor("off")).toEqual([]);
    expect(phrasesFor("Ship it\nwrapped up")).toEqual(["ship it", "wrapped up"]);
  });
});

describe("a finished chat with unsaved work in its own checkout", () => {
  const git = (cwd: string, args: string[]) => runGit(cwd, args, { timeoutMs: 10_000 });

  test("is not archived until the work is committed; tooling junk does not hold it", async () => {
    const dir = mkdtempSync(join(tmpdir(), "finished-unsaved-"));
    try {
      await git(dir, ["init", "-q"]);
      const db = new Database(":memory:");
      db.exec("CREATE TABLE topics (id TEXT, session_key TEXT, archived INTEGER, worktree_id TEXT)");
      db.exec("CREATE TABLE worktrees (id TEXT, abs_path TEXT)");
      db.exec("CREATE TABLE messages (session_key TEXT, role TEXT, content TEXT, timestamp TEXT, sort_order INTEGER, blocks TEXT)");
      db.run("INSERT INTO topics VALUES ('own', 'k-own', 0, 'w1'), ('shared', 'k-shared', 0, NULL), ('gone', 'k-gone', 0, 'w2')");
      db.run("INSERT INTO worktrees VALUES ('w1', ?), ('w2', ?)", [dir, join(dir, "removed")]);
      for (const id of ["own", "shared", "gone"]) db.run("INSERT INTO messages (session_key, role, content, timestamp, sort_order) VALUES (?, 'assistant', 'all done here', '2026-12-06T10:00:00Z', 0)", [`k-${id}`]);
      const sweep = async () => {
        const unsaved = await sessionsWithUnsavedWork(db, verdictsOf(db), git);
        return sweepFinishedSessions({ db, phrases: () => ["all done here"], verdicts: () => verdictsOf(db), archive: () => {}, isLive: (sk) => unsaved.has(sk), now: () => NOW }).sort();
      };

      writeFileSync(join(dir, "draft.txt"), "not committed");
      expect(await sweep()).toEqual(["gone", "shared"]);

      rmSync(join(dir, "draft.txt"));
      writeFileSync(join(dir, ".claude-task-summary.md"), "tooling");
      expect(await sweep()).toEqual(["gone", "own", "shared"]);

      const silent = async () => ({ code: 124, stdout: "", stderr: "timeout" });
      expect([...await sessionsWithUnsavedWork(db, verdictsOf(db), silent)]).toEqual(["k-own"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
