/**
 * Open questions through the real router: an agent pins questions by session key,
 * they persist, and withdrawing closes them (an answer closes them from the chat
 * route: `chat.open-question-answer.test.ts`).
 * @covers OPENQ-01
 * @covers OPENQ-09
 * @covers OPENQ-10
 */
import { describe, expect, test, beforeEach } from "bun:test";
import { Database } from "bun:sqlite";
import { readdirSync, readFileSync } from "fs";
import { join } from "path";
import { createGoalsRouter } from "./goals";
import { validateOutbound } from "../../shared/ws-outbound";

let db: Database;
let broadcasts: Array<Record<string, unknown>>;
let router: ReturnType<typeof createGoalsRouter>;

function matchRoute(pathname: string, pattern: string): Record<string, string> | null {
  const pp = pattern.split("/"); const xs = pathname.split("/");
  if (pp.length !== xs.length) return null;
  const params: Record<string, string> = {};
  for (let i = 0; i < pp.length; i++) {
    if (pp[i]!.startsWith(":")) params[pp[i]!.slice(1)] = xs[i]!;
    else if (pp[i] !== xs[i]) return null;
  }
  return params;
}

async function call(method: string, path: string, body?: unknown) {
  const req = new Request(`http://x${path}`, {
    method,
    ...(body !== undefined ? { body: JSON.stringify(body), headers: { "content-type": "application/json" } } : {}),
  });
  const res = await router(req, new URL(req.url), path, method);
  return { status: res?.status ?? 0, body: res ? await res.json() : null };
}

beforeEach(() => {
  db = new Database(":memory:");
  db.run("CREATE TABLE topics (id TEXT PRIMARY KEY, session_key TEXT)");
  db.run("CREATE TABLE global_orchestrator_sessions (scope TEXT PRIMARY KEY, topic_id TEXT NOT NULL UNIQUE, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)");
  const dir = join(import.meta.dir, "..", "db", "migrations");
  db.run(readFileSync(join(dir, readdirSync(dir).find((f) => f.endsWith("-open-questions.sql"))!), "utf-8"));
  db.run("INSERT INTO topics (id, session_key) VALUES ('t1', 'topic:aaaaaaaa')");
  broadcasts = [];
  const ctx = {
    db,
    json: (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } }),
    readJSON: async (req: Request) => { try { return await req.json(); } catch { return null; } },
    matchRoute,
    errorResponse: (status: number, error: string) => new Response(JSON.stringify({ error }), { status }),
    broadcast: (msg: Record<string, unknown>) => { broadcasts.push(msg); },
    getTopicBySessionKey: (key: string) => {
      const row = db.query("SELECT id FROM topics WHERE session_key = ?").get(key) as { id: string } | null;
      return row ? { id: row.id, sessionKey: key } : null;
    },
  };
  router = createGoalsRouter(ctx as never);
});

describe("open questions", () => {
  test("two questions stack, keep their options and the recommended one, and announce themselves", async () => {
    const a = await call("POST", "/api/sessions/topic:aaaaaaaa/open-questions", {
      question: "Which database?",
      options: [{ label: "SQLite" }, { label: "Postgres", recommended: true }, { label: "x", recommended: true }],
    });
    expect(a.status).toBe(201);
    await call("POST", "/api/sessions/topic:aaaaaaaa/open-questions", { question: "Ship today?", options: ["Yes", "No"] });
    const list = await call("GET", "/api/topics/t1/open-questions");
    expect(list.body.questions.map((q: { question: string }) => q.question)).toEqual(["Which database?", "Ship today?"]);
    expect(list.body.questions[0].options.filter((o: { recommended?: boolean }) => o.recommended).map((o: { label: string }) => o.label)).toEqual(["Postgres"]);
    expect(broadcasts.at(-1)).toMatchObject({ type: "open-questions:updated", topicId: "t1" });
  });

  test("withdrawing closes the question by whole or short id; a closed, unknown or ambiguous one is 404", async () => {
    const a = (await call("POST", "/api/sessions/topic:aaaaaaaa/open-questions", { question: "A?" })).body.question.id;
    const b = (await call("POST", "/api/sessions/topic:aaaaaaaa/open-questions", { question: "B?" })).body.question.id;
    const withdraw = async (id: string) => (await call("DELETE", `/api/sessions/topic:aaaaaaaa/open-questions/${id}`)).status;
    expect(await withdraw(a.slice(0, 7))).toBe(404);
    expect(await withdraw(a.slice(0, 8))).toBe(200);
    expect(await withdraw(b)).toBe(200);
    expect((await call("GET", "/api/topics/t1/open-questions")).body.questions).toEqual([]);
    expect(await withdraw(a.slice(0, 8))).toBe(404);
    for (const tail of ["1", "2"]) db.run("INSERT INTO open_questions (id, topic_id, question, created_at) VALUES (?, 't1', ?, '2026-12-22')", [`cccccccc-${tail}`, `C${tail}?`]);
    expect(await withdraw("cccccccc")).toBe(404);
    expect(await withdraw("cccccccc-1")).toBe(200);
  });

  // @covers OPENQ-10
  test("the pictures of the question and of its options are stored, listed and announced", async () => {
    const asked = await call("POST", "/api/sessions/topic:aaaaaaaa/open-questions", {
      question: "Which cover?",
      images: [" /m/now.png ", "", 7, "/m/b.png", "/m/c.png", "/m/d.png", "/m/e.png"],
      options: [{ label: "Blue", image: " /m/blue.png " }, { label: "Red", image: 3 }],
    });
    expect(asked.status).toBe(201);
    const expected = {
      question: "Which cover?",
      images: ["/m/now.png", "/m/b.png", "/m/c.png", "/m/d.png"],
      options: [{ label: "Blue", image: "/m/blue.png" }, { label: "Red" }],
    };
    expect(asked.body.question).toMatchObject(expected);
    for (const path of ["/api/topics/t1/open-questions", "/api/open-questions"]) {
      expect((await call("GET", path)).body.questions[0]).toMatchObject(expected);
    }
    const frame = broadcasts.at(-1)!;
    expect((frame.questions as unknown[])[0]).toMatchObject(expected);
    expect(validateOutbound(frame).ok).toBe(true);
    const wrong = { ...frame, questions: [{ ...(frame.questions as object[])[0], images: "/m/now.png" }] };
    expect(validateOutbound(wrong).ok).toBe(false);
  });

  // @covers OPENQ-10
  test("a row written before the pictures reads as it did, and a question without any stays a plain list", async () => {
    db.run("INSERT INTO open_questions (id, topic_id, question, options_json, created_at) VALUES ('old', 't1', 'Old?', '[{\"label\":\"Yes\"}]', '2026-12-18')");
    await call("POST", "/api/sessions/topic:aaaaaaaa/open-questions", { question: "New?", options: ["Yes"] });
    const { questions } = (await call("GET", "/api/topics/t1/open-questions")).body;
    for (const q of questions) {
      expect(q.options).toEqual([{ label: "Yes" }]);
      expect("images" in q).toBe(false);
    }
    expect(db.query("SELECT options_json FROM open_questions WHERE question = 'New?'").get()).toEqual({ options_json: '[{"label":"Yes"}]' });
  });

  // @covers OPENQ-10
  test("asked again with the pictures it forgot, the question keeps its id and gains them", async () => {
    const path = "/api/sessions/topic:aaaaaaaa/open-questions";
    const first = (await call("POST", path, { question: "Which?", options: ["A", "B"] })).body.question;
    const second = (await call("POST", path, { question: "Which?", images: ["/m/a.png"], options: ["A", "B"] })).body.question;
    expect(second).toEqual({ ...first, images: ["/m/a.png"] });
    // Without pictures the repeat changes nothing: those already there stay.
    expect((await call("POST", path, { question: "Which?" })).body.question).toEqual(second);
  });

  test("a session with no topic is refused", async () => {
    expect((await call("POST", "/api/sessions/topic:zzzzzzzz/open-questions", { question: "A?" })).status).toBe(404);
  });

  test("the bell reads every open question of every chat in one list", async () => {
    db.run("INSERT INTO topics (id, session_key) VALUES ('t2', 'topic:bbbbbbbb')");
    await call("POST", "/api/sessions/topic:aaaaaaaa/open-questions", { question: "A?" });
    await call("POST", "/api/sessions/topic:bbbbbbbb/open-questions", { question: "B?" });
    const all = (await call("GET", "/api/open-questions")).body.questions as Array<{ topicId: string }>;
    expect(all.map((q) => q.topicId).sort()).toEqual(["t1", "t2"]);
  });
});
