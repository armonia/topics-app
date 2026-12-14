/**
 * @covers BROWSER-CHAT-01
 */
import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createNavigatePersister, resolveContextTopic } from "./resolve-context-topic";
import type { Topic } from "../types";

function setup() {
  const db = new Database(":memory:");
  db.run(`CREATE TABLE topics (id TEXT PRIMARY KEY, session_key TEXT UNIQUE, browser_state TEXT)`);
  const rows: [string, string, string | null][] = [
    ["aaaaaaaa-1111", "topic:aaaaaaaa", null],
    ["bbbbbbbb-2222", "custom:key", null],
    ["0bad0bad-0000", "topic:0bad0bad", "{not json"],
    ["cccccccc-3333", "topic:cccccccc", JSON.stringify({ contextId: "ctx-stored" })],
  ];
  for (const r of rows) db.run(`INSERT INTO topics VALUES (?, ?, ?)`, r);
  const toTopic = (r: { id: string; session_key: string } | null) =>
    r ? ({ id: r.id, sessionKey: r.session_key } as unknown as Topic) : null;
  return {
    db,
    getTopicById: (id: string) => toTopic(db.query(`SELECT * FROM topics WHERE id = ?`).get(id) as never),
    getTopicBySessionKey: (k: string) => toTopic(db.query(`SELECT * FROM topics WHERE session_key = ?`).get(k) as never),
  };
}

describe("resolveContextTopic", () => {
  test("8-char sessionKey prefix", () => expect(resolveContextTopic(setup(), "aaaaaaaa")?.id).toBe("aaaaaaaa-1111"));
  test("full topic id (chat panes)", () => expect(resolveContextTopic(setup(), "bbbbbbbb-2222")?.id).toBe("bbbbbbbb-2222"));
  test("stored browserState.contextId", () => expect(resolveContextTopic(setup(), "ctx-stored")?.id).toBe("cccccccc-3333"));
  test("prefix with non-standard sessionKey", () => expect(resolveContextTopic(setup(), "bbbbbbbb")?.id).toBe("bbbbbbbb-2222"));
  test("unknown context", () => expect(resolveContextTopic(setup(), "zzzzzzzz-temp")).toBeNull());
});

test("a malformed browser_state row does not break lookups by stored contextId", () => {
  expect(resolveContextTopic(setup(), "ctx-stored")?.id).toBe("cccccccc-3333");
  expect(resolveContextTopic(setup(), "ctx-missing")).toBeNull();
});

describe("onNavigate persister", () => {
  function run(contextId: string) {
    const deps = setup();
    const queries: string[] = [];
    const query = deps.db.query.bind(deps.db);
    deps.db.query = ((sql: string) => { queries.push(sql); return query(sql); }) as typeof deps.db.query;
    const writes: [string, unknown][] = [];
    let fullScans = 0;
    // The real ctx also carries loadTopics: a persister that reaches for it fails here.
    const ctx = {
      getTopicById: deps.getTopicById,
      getTopicBySessionKey: deps.getTopicBySessionKey,
      setTopicBrowserState: (id: string, state: unknown) => { writes.push([id, state]); },
      loadTopics: () => { fullScans++; throw new Error("full topics scan on navigation"); },
    };
    createNavigatePersister({ db: deps.db, ctx })(contextId, "https://example.com/", { width: 800, height: 600 });
    return { writes, fullScans, queries };
  }

  for (const id of ["aaaaaaaa", "bbbbbbbb-2222", "ctx-stored", "bbbbbbbb", "zzzzzzzz-temp"]) {
    test(`never scans the whole topics table (${id})`, () => {
      const { fullScans, queries } = run(id);
      expect(fullScans).toBe(0);
      expect(queries.length).toBeGreaterThan(0);
      for (const sql of queries) expect(sql).toMatch(/\bWHERE\b/i);
    });
  }

  test("writes the last URL on the owning topic", () => {
    const { writes } = run("bbbbbbbb-2222");
    expect(writes).toHaveLength(1);
    expect(writes[0][0]).toBe("bbbbbbbb-2222");
    expect(writes[0][1]).toMatchObject({ url: "https://example.com/", contextId: "bbbbbbbb-2222" });
  });

  test("an unknown context writes nothing", () => expect(run("zzzzzzzz-temp").writes).toHaveLength(0));
});
