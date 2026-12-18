/**
 * A parked question holds the restart - and stops holding it when it is over.
 *
 * The two tests that matter are the two halves of the same promise. If an open
 * question does not park its session, the restart cuts a panel a person was
 * about to answer (2026-08-28, 19:05, topic:4c935add). If an ANSWERED or a
 * long-dead one keeps parking it, what has been built is not a deferral, it is
 * a block: a restart that never arrives and nobody can explain.
 *
 * @covers HOLD-05
 */
import { test, expect, describe } from "bun:test";
import { Database } from "bun:sqlite";
import { sessionsParkedOnQuestion, chatsParkedOnQuestion, PARKED_ROW_CACHE_MS } from "./parked-asks";

const NOW = 1_800_000_000_000;
const ASK_LIFETIME_MS = 24 * 60 * 60 * 1000;

const toolCalls = (status: string, startedAt?: number) =>
  JSON.stringify([{
    id: "toolu_1",
    name: "mcp__topics__ask_user_question",
    status,
    ...(startedAt === undefined ? {} : { startedAt }),
  }]);

const parked = (rows: Parameters<typeof sessionsParkedOnQuestion>[0]) =>
  sessionsParkedOnQuestion(rows, { now: NOW, ttlMs: ASK_LIFETIME_MS });

describe("sessionsParkedOnQuestion - chi sta aspettando una persona", () => {
  test("a question whose asking process is gone parks nothing: a restart cannot hurt it", () => {
    // It still waits for the person, on its row, and its answer goes out as
    // the next message. Holding every reload for it would be a block with a
    // nicer name, since no process is left for the reload to spare.
    const gone = JSON.stringify([{ id: "toolu_1", name: "mcp__topics__ask_user_question", status: "waiting_for_input", startedAt: NOW - 60_000, askerGone: true }]);
    expect(parked([{ sessionKey: "topic:gone", toolCalls: gone, blocks: null }])).toEqual([]);
  });

  test("una domanda aperta parcheggia la sua sessione", () => {
    expect(parked([
      { sessionKey: "topic:4c935add", toolCalls: toolCalls("waiting_for_input", NOW - 60_000), blocks: null },
    ])).toEqual(["topic:4c935add"]);
  });

  /**
   * THE HALF THAT KEEPS IT A DEFERRAL. Answering flips the tool's status
   * (`/api/chat/tool-response` writes `running`), and from that instant the row
   * holds nothing: the turn is working again and the other sources speak for
   * it.
   */
  test("una domanda GIA' RISPOSTA non trattiene piu' niente", () => {
    expect(parked([
      { sessionKey: "topic:4c935add", toolCalls: toolCalls("running", NOW - 60_000), blocks: null },
    ])).toEqual([]);
    expect(parked([
      { sessionKey: "topic:4c935add", toolCalls: toolCalls("success", NOW - 60_000), blocks: null },
    ])).toEqual([]);
  });

  /**
   * THE OTHER FLOOR. A row that outlived the ask TTL is a question no human
   * attention is coming back to; holding the restart on it forever would be the
   * block, not the deferral.
   */
  test("una domanda piu' vecchia del TTL non trattiene", () => {
    expect(parked([
      { sessionKey: "topic:old", toolCalls: toolCalls("waiting_for_input", NOW - ASK_LIFETIME_MS - 1), blocks: null },
    ])).toEqual([]);
  });

  /**
   * THE ROW IS THE ONLY SOURCE THAT SURVIVES A RESTART, and after the restart
   * the question is no longer the last message of the session: the "turn
   * interrupted" notice has been written underneath it. So the window is
   * scanned, not just its bottom row.
   */
  test("la domanda non e' l'ultima riga: la si trova lo stesso", () => {
    expect(parked([
      { sessionKey: "topic:4c935add", toolCalls: null, blocks: null },
      { sessionKey: "topic:4c935add", toolCalls: toolCalls("waiting_for_input", NOW - 5_000), blocks: null },
    ])).toEqual(["topic:4c935add"]);
  });

  test("una sessione sola, anche con due righe aperte", () => {
    expect(parked([
      { sessionKey: "topic:a", toolCalls: toolCalls("waiting_for_input", NOW - 1_000), blocks: null },
      { sessionKey: "topic:a", toolCalls: toolCalls("waiting_for_input", NOW - 2_000), blocks: null },
      { sessionKey: "topic:b", toolCalls: toolCalls("waiting_for_input", NOW - 3_000), blocks: null },
    ])).toEqual(["topic:a", "topic:b"]);
  });

  /**
   * With no timestamp the wait exists all the same (`waitingAskStartedAt` says
   * so plainly): a panel on screen does not stop being on screen because
   * nobody wrote down when it opened.
   */
  test("una domanda senza `startedAt` trattiene ugualmente", () => {
    expect(parked([
      { sessionKey: "topic:senza-ora", toolCalls: toolCalls("waiting_for_input"), blocks: null },
    ])).toEqual(["topic:senza-ora"]);
  });

  test("il permesso e' lo stesso fatto: la chat aspetta te", () => {
    expect(parked([
      { sessionKey: "topic:perm", toolCalls: toolCalls("awaiting_permission", NOW - 1_000), blocks: null },
    ])).toEqual(["topic:perm"]);
  });

  test("una sessione senza chiave non e' parcheggiabile", () => {
    expect(parked([
      { sessionKey: null, toolCalls: toolCalls("waiting_for_input", NOW), blocks: null },
    ])).toEqual([]);
  });

  test("niente righe, niente da trattenere", () => {
    expect(parked([])).toEqual([]);
  });
});

/**
 * AN ARCHIVED TOPIC HAS NO SCREEN LEFT.
 *
 * Archiving takes away the row and the tab, so the panel is on nobody's
 * display: the answer that would end the wait can never be clicked. Left in
 * the list, that question defers every restart until the ask TTL expires a day
 * later, and a deferral nobody can end is a block (card 6c2dc14c).
 */
describe("sessionsParkedOnQuestion - un topic archiviato non trattiene", () => {
  test("una domanda su un topic archiviato sparisce dalla lista", () => {
    expect(parked([
      { sessionKey: "topic:archived", toolCalls: toolCalls("waiting_for_input", NOW - 60_000), blocks: null, archived: true },
    ])).toEqual([]);
  });

  test("la chat viva accanto a quella archiviata resta", () => {
    expect(parked([
      { sessionKey: "topic:archived", toolCalls: toolCalls("waiting_for_input", NOW - 60_000), blocks: null, archived: true },
      { sessionKey: "topic:live", toolCalls: toolCalls("waiting_for_input", NOW - 60_000), blocks: null },
    ])).toEqual(["topic:live"]);
  });
});

describe("chatsParkedOnQuestion - il registro in memoria non riapre un archiviato", () => {
  /** A database handle with two answers: the archived keys, and the messages. */
  const fakeDb = (archivedKeys: string[], messages: Array<{ session_key: string; tool_calls: string | null }>, reads = { bodies: 0 }) => ({
    prepare(sql: string) {
      if (sql.includes("FROM topics")) {
        return { iterate: () => archivedKeys.map((session_key) => ({ session_key })) };
      }
      if (sql.includes("WHERE rowid = ?")) {
        return { iterate: () => [], get: (id: unknown) => { reads.bodies++; const m = messages[Number(id)]; return m ? { tool_calls: m.tool_calls, blocks: null } : null; } };
      }
      return { iterate: () => messages.map((m, id) => ({ id, session_key: m.session_key, lt: m.tool_calls?.length ?? null, lb: null })) };
    },
  });
  const identity = (v: unknown) => (typeof v === "string" ? v : null);

  test("una chiave archiviata non rientra dal fast path", () => {
    const db = fakeDb(["topic:archived"], []);
    expect(chatsParkedOnQuestion(db, identity, {
      now: NOW, ttlMs: ASK_LIFETIME_MS, fastPathKeys: ["topic:archived", "topic:live"],
    })).toEqual(["topic:live"]);
  });

  test("la riga archiviata sul disco non trattiene", () => {
    const db = fakeDb(["topic:archived"], [
      { session_key: "topic:archived", tool_calls: toolCalls("waiting_for_input", NOW - 1_000) },
      { session_key: "topic:live", tool_calls: toolCalls("waiting_for_input", NOW - 1_000) },
    ]);
    expect(chatsParkedOnQuestion(db, identity, {
      now: NOW, ttlMs: ASK_LIFETIME_MS, fastPathKeys: [],
    })).toEqual(["topic:live"]);
  });

  test("a second scan decodes only the rows that changed", () => {
    const reads = { bodies: 0 };
    const messages = [
      { session_key: "topic:a", tool_calls: toolCalls("waiting_for_input", NOW - 1_000) },
      { session_key: "topic:b", tool_calls: null as string | null },
    ];
    const db = fakeDb([], messages, reads);
    const opts = { now: NOW, ttlMs: ASK_LIFETIME_MS, fastPathKeys: [] };
    expect(chatsParkedOnQuestion(db, identity, opts)).toEqual(["topic:a"]);
    expect(reads.bodies).toBe(2);
    expect(chatsParkedOnQuestion(db, identity, opts)).toEqual(["topic:a"]);
    expect(reads.bodies).toBe(2);
    // topic:b asks a question: its blob changes length, only that row is read again.
    messages[1].tool_calls = toolCalls("waiting_for_input", NOW - 500);
    expect(chatsParkedOnQuestion(db, identity, opts).sort()).toEqual(["topic:a", "topic:b"]);
    expect(reads.bodies).toBe(3);
  });
});

describe("chatsParkedOnQuestion - between two full passes only what can change is read", () => {
  /** A real SQLite file in memory, wrapped to count the head rows each pass walks. */
  function realDb() {
    const db = new Database(":memory:");
    db.run(`CREATE TABLE messages (id TEXT PRIMARY KEY, session_key TEXT, tool_calls TEXT, blocks TEXT, partial INTEGER DEFAULT 0, timestamp TEXT)`);
    db.run(`CREATE TABLE topics (session_key TEXT, archived INTEGER)`);
    const counter = { heads: 0 };
    const reader = {
      prepare(sql: string) {
        const st = db.prepare(sql);
        return {
          iterate: (...p: unknown[]) => {
            const rows = st.all(...(p as never[]));
            if (sql.includes("length(tool_calls)")) counter.heads += rows.length;
            return rows;
          },
          get: (...p: unknown[]) => st.get(...(p as never[])),
        };
      },
    };
    return { db, reader, counter };
  }
  const identity = (v: unknown) => (typeof v === "string" ? v : null);
  const iso = (msAgo: number) => new Date(Date.now() - msAgo).toISOString();

  test("old settled rows are not walked again, an answer and a new question are still seen", () => {
    const { db, reader, counter } = realDb();
    const now = Date.now();
    const insert = db.prepare(`INSERT INTO messages (id, session_key, tool_calls, timestamp) VALUES (?, ?, ?, ?)`);
    for (let i = 0; i < 500; i++) insert.run(`old${i}`, `topic:o${i}`, toolCalls("success", now - 5 * 3_600_000), iso(5 * 3_600_000));
    insert.run("ask", "topic:asker", toolCalls("waiting_for_input", now - 5 * 3_600_000), iso(5 * 3_600_000));
    const opts = { now, ttlMs: ASK_LIFETIME_MS, fastPathKeys: [] };

    expect(chatsParkedOnQuestion(reader, identity, opts)).toEqual(["topic:asker"]);
    expect(counter.heads).toBe(501);

    counter.heads = 0;
    expect(chatsParkedOnQuestion(reader, identity, { ...opts, now: now + 1_000 })).toEqual(["topic:asker"]);
    expect(counter.heads).toBeLessThan(5);

    // The old waiting row gets its answer, and a brand-new chat asks.
    db.prepare(`UPDATE messages SET tool_calls = ? WHERE id = 'ask'`).run(toolCalls("success", now - 5 * 3_600_000) + "  ");
    insert.run("new", "topic:new", toolCalls("waiting_for_input", now), iso(0));
    counter.heads = 0;
    expect(chatsParkedOnQuestion(reader, identity, { ...opts, now: now + 2_000 })).toEqual(["topic:new"]);
    expect(counter.heads).toBeLessThan(5);
  });

  test("a deleted question (cancelled, chat cleared) stops parking its chat at the next delta pass", () => {
    const { db, reader } = realDb();
    const now = Date.now();
    db.prepare(`INSERT INTO messages (id, session_key, tool_calls, timestamp) VALUES (?, ?, ?, ?)`)
      .run("gone", "topic:gone", toolCalls("waiting_for_input", now - 5 * 3_600_000), iso(5 * 3_600_000));
    const opts = { now, ttlMs: ASK_LIFETIME_MS, fastPathKeys: [] };
    expect(chatsParkedOnQuestion(reader, identity, opts)).toEqual(["topic:gone"]);
    db.run(`DELETE FROM messages WHERE id = 'gone'`);
    expect(chatsParkedOnQuestion(reader, identity, { ...opts, now: now + 1_000 })).toEqual([]);
  });
});

describe("chatsParkedOnQuestion - the periodic full pass does not decode every settled row again", () => {
  const identity = (v: unknown) => (typeof v === "string" ? v : null);
  const iso = (ms: number) => new Date(ms).toISOString();

  /**
   * [LAG] profile 2026-12-16 (`whatIsStillWorking` -> `chatsParkedOnQuestion`,
   * keep-awake tick and vacuum gate): every PARKED_ROW_CACHE_MS the full pass
   * threw away every verdict and decoded two days of blobs again, synchronously.
   */
  test("a full pass after PARKED_ROW_CACHE_MS decodes only waiting and recent rows", () => {
    const db = new Database(":memory:");
    db.run(`CREATE TABLE messages (id TEXT PRIMARY KEY, session_key TEXT, tool_calls TEXT, blocks TEXT, partial INTEGER DEFAULT 0, timestamp TEXT)`);
    db.run(`CREATE TABLE topics (session_key TEXT, archived INTEGER)`);
    const now = Date.now();
    const insert = db.prepare(`INSERT INTO messages (id, session_key, tool_calls, timestamp) VALUES (?, ?, ?, ?)`);
    for (let i = 0; i < 300; i++) insert.run(`old${i}`, `topic:o${i}`, toolCalls("success", now - 5 * 3_600_000), iso(now - 5 * 3_600_000));
    insert.run("ask", "topic:asker", toolCalls("waiting_for_input", now - 5 * 3_600_000), iso(now - 5 * 3_600_000));
    insert.run("fresh", "topic:fresh", toolCalls("success", now - 60_000), iso(now - 60_000));
    let decodes = 0;
    const counting = (v: unknown) => { decodes++; return identity(v); };
    const opts = { now, ttlMs: ASK_LIFETIME_MS, fastPathKeys: [] };

    expect(chatsParkedOnQuestion(db, counting, opts)).toEqual(["topic:asker"]);
    // Two columns per row decoded on the first pass.
    expect(decodes).toBe(302 * 2);

    decodes = 0;
    const later = now + PARKED_ROW_CACHE_MS + 1_000;
    expect(chatsParkedOnQuestion(db, counting, { ...opts, now: later })).toEqual(["topic:asker"]);
    // Only the waiting row and the recent one, not the 300 settled ones.
    expect(decodes).toBe(2 * 2);
  });

  test("the full pass still sees a same-length answer on a waiting row", () => {
    const db = new Database(":memory:");
    db.run(`CREATE TABLE messages (id TEXT PRIMARY KEY, session_key TEXT, tool_calls TEXT, blocks TEXT, partial INTEGER DEFAULT 0, timestamp TEXT)`);
    db.run(`CREATE TABLE topics (session_key TEXT, archived INTEGER)`);
    const now = Date.now();
    const waiting = toolCalls("waiting_for_input", now - 5 * 3_600_000);
    // Same byte length, different status: the case only the full pass catches.
    const answered = waiting.replace("waiting_for_input", "success__________________".slice(0, "waiting_for_input".length));
    expect(answered.length).toBe(waiting.length);
    db.prepare(`INSERT INTO messages (id, session_key, tool_calls, timestamp) VALUES (?, ?, ?, ?)`)
      .run("ask", "topic:asker", waiting, iso(now - 5 * 3_600_000));
    const opts = { now, ttlMs: ASK_LIFETIME_MS, fastPathKeys: [] };
    expect(chatsParkedOnQuestion(db, identity, opts)).toEqual(["topic:asker"]);
    db.prepare(`UPDATE messages SET tool_calls = ? WHERE id = 'ask'`).run(answered);
    expect(chatsParkedOnQuestion(db, identity, { ...opts, now: now + PARKED_ROW_CACHE_MS + 1_000 })).toEqual([]);
  });
});
