/**
 * Open questions through the real router: an agent pins questions by session key,
 * they persist, and withdrawing closes them (an answer closes them from the chat
 * route: `chat.open-question-answer.test.ts`).
 * @covers OPENQ-01
 * @covers OPENQ-09
 * @covers OPENQ-10
 * @covers OPENQ-12
 */
import { NO_CARDS_DDL, OPEN_QUESTIONS_DDL } from "../db/test-schema";
import { describe, expect, test, beforeEach } from "bun:test";
import { Database } from "bun:sqlite";
import { createGoalsRouter } from "./goals";
import { validateOutbound } from "../../shared/ws-outbound";
import { USER_ASK_REFUSAL } from "../../shared/ask-class";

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
  db.run(OPEN_QUESTIONS_DDL);
  db.run(NO_CARDS_DDL);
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
      class: "decision",
      question: "Which database?",
      options: [{ label: "SQLite" }, { label: "Postgres", recommended: true }, { label: "x", recommended: true }],
    });
    expect(a.status).toBe(201);
    await call("POST", "/api/sessions/topic:aaaaaaaa/open-questions", { class: "decision", question: "Ship today?", options: ["Yes", "No"] });
    const list = await call("GET", "/api/topics/t1/open-questions");
    expect(list.body.questions.map((q: { question: string }) => q.question)).toEqual(["Which database?", "Ship today?"]);
    expect(list.body.questions[0].options.filter((o: { recommended?: boolean }) => o.recommended).map((o: { label: string }) => o.label)).toEqual(["Postgres"]);
    expect(broadcasts.at(-1)).toMatchObject({ type: "open-questions:updated", topicId: "t1" });
  });

  test("withdrawing closes the question by whole or short id; a closed, unknown or ambiguous one is 404", async () => {
    const a = (await call("POST", "/api/sessions/topic:aaaaaaaa/open-questions", { class: "decision", question: "A?" })).body.question.id;
    const b = (await call("POST", "/api/sessions/topic:aaaaaaaa/open-questions", { class: "decision", question: "B?" })).body.question.id;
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
      class: "decision",
      question: "Which cover?",
      images: [" /m/now.png ", "", 7, "/m/b.png", "/m/c.png", "/m/d.png", "/m/e.png"],
      options: [{ label: "Blue", image: " /m/blue.png " }, { label: "Red", image: 3 }],
    });
    expect(asked.status).toBe(201);
    const expected = {
      class: "decision",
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
  test("a row written before the pictures reads as it did, and a new one without any stores no picture list", async () => {
    db.run("INSERT INTO open_questions (id, topic_id, question, options_json, created_at) VALUES ('old', 't1', 'Old?', '[{\"label\":\"Yes\"}]', '2026-12-18')");
    await call("POST", "/api/sessions/topic:aaaaaaaa/open-questions", { class: "decision", question: "New?", options: ["Yes"] });
    const { questions } = (await call("GET", "/api/topics/t1/open-questions")).body;
    for (const q of questions) {
      expect(q.options).toEqual([{ label: "Yes" }]);
      expect("images" in q).toBe(false);
      expect(q.class).toBe(q.question === "Old?" ? undefined : "decision");
    }
    expect(db.query("SELECT options_json FROM open_questions WHERE question = 'New?'").get()).toEqual({ options_json: '{"class":"decision","options":[{"label":"Yes"}]}' });
  });

  // @covers OPENQ-10
  test("asked again with the pictures it forgot, the question keeps its id and gains them", async () => {
    const path = "/api/sessions/topic:aaaaaaaa/open-questions";
    const first = (await call("POST", path, { class: "decision", question: "Which?", options: ["A", "B"] })).body.question;
    const second = (await call("POST", path, { class: "decision", question: "Which?", images: ["/m/a.png"], options: ["A", "B"] })).body.question;
    expect(second).toEqual({ ...first, images: ["/m/a.png"] });
    // Without pictures the repeat changes nothing: those already there stay.
    expect((await call("POST", path, { class: "decision", question: "Which?" })).body.question).toEqual(second);
  });

  // @covers OPENQ-12
  test("a question with no class, or a technical one, is refused and nothing is pinned", async () => {
    const path = "/api/sessions/topic:aaaaaaaa/open-questions";
    for (const extra of [{}, { class: "technical" }, { class: "system" }, { class: "whatever" }]) {
      const res = await call("POST", path, { question: "Install the hub?", ...extra });
      expect(res.status).toBe(400);
      expect(res.body.error).toBe(USER_ASK_REFUSAL);
    }
    expect((await call("GET", path)).body.questions).toEqual([]);
    expect(broadcasts).toEqual([]);
  });

  // @covers OPENQ-12
  test("a question with a person class passes and is listed and announced with it", async () => {
    const asked = await call("POST", "/api/sessions/topic:aaaaaaaa/open-questions", { question: "Spend 40?", class: "money" });
    expect(asked.status).toBe(201);
    expect(asked.body.question.class).toBe("money");
    expect((await call("GET", "/api/topics/t1/open-questions")).body.questions[0].class).toBe("money");
    const frame = broadcasts.at(-1)!;
    expect((frame.questions as Array<{ class?: string }>)[0]!.class).toBe("money");
    expect(validateOutbound(frame).ok).toBe(true);
  });

  test("a session with no topic is refused", async () => {
    expect((await call("POST", "/api/sessions/topic:zzzzzzzz/open-questions", { class: "decision", question: "A?" })).status).toBe(404);
  });

  test("the bell reads every open question of every chat in one list", async () => {
    db.run("INSERT INTO topics (id, session_key) VALUES ('t2', 'topic:bbbbbbbb')");
    await call("POST", "/api/sessions/topic:aaaaaaaa/open-questions", { class: "decision", question: "A?" });
    await call("POST", "/api/sessions/topic:bbbbbbbb/open-questions", { class: "decision", question: "B?" });
    const all = (await call("GET", "/api/open-questions")).body.questions as Array<{ topicId: string }>;
    expect(all.map((q) => q.topicId).sort()).toEqual(["t1", "t2"]);
  });
});

describe("a question in a chat: the forms are refused, never the length", () => {
  const ask = (question: string, more: Record<string, unknown> = {}) => call("POST", "/api/sessions/topic:aaaaaaaa/open-questions", { class: "decision", question, ...more });

  test("300 characters on two lines are taken whole, with no short sentence", async () => {
    const long = `Attivo il piano da venti euro al mese?\n${"Il rischio è che si rinnovi da solo. ".repeat(8)}`.trim();
    expect(long.length).toBeGreaterThan(300);
    const asked = await ask(long);
    expect(asked.status).toBe(201);
    expect(asked.body.question.question).toBe(long);
    expect(asked.body.question.short).toBeUndefined();
  });

  test("a path is refused, and says so", async () => {
    const asked = await ask("Cancello le copie in /srv/copie?");
    expect(asked.status).toBe(400);
    expect(asked.body.error).toContain("holds a file path");
  });

  test("short and yes are kept when said; a short of 91 characters is refused", async () => {
    const asked = await ask("Attivo il piano?", { short: " Attivo il piano? ", yes: "Il piano parte da oggi." });
    expect(asked.status).toBe(201);
    expect(asked.body.question).toMatchObject({ short: "Attivo il piano?", yes: "Il piano parte da oggi." });
    const list = await call("GET", "/api/topics/t1/open-questions");
    expect(list.body.questions[0]).toMatchObject({ short: "Attivo il piano?", yes: "Il piano parte da oggi." });
    const long = await ask("Altra domanda?", { short: "x".repeat(91) });
    expect(long.status).toBe(400);
    expect(long.body.error).toContain("at most 90 characters, got 91");
  });
});
