import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { resolveContextTopic } from "./resolve-context-topic";
import type { Topic } from "../types";

function setup() {
  const db = new Database(":memory:");
  db.run(`CREATE TABLE topics (id TEXT PRIMARY KEY, session_key TEXT UNIQUE, browser_state TEXT)`);
  const rows: [string, string, string | null][] = [
    ["aaaaaaaa-1111", "topic:aaaaaaaa", null],
    ["bbbbbbbb-2222", "custom:key", null],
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

test("boot/browser.ts never falls back to the full loadTopics() scan", async () => {
  // onNavigate fires on every navigation; a loadTopics() there reads every row
  // and ~98 MB of system_prompt on the main thread (measured 88-820 ms).
  const src = await Bun.file(new URL("./browser.ts", import.meta.url)).text();
  expect(src).not.toMatch(/loadTopics\(/);
});
