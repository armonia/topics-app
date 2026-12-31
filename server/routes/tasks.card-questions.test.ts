/**
 * The two doors of a question asked while the agent works: the agent's own route pins it on its card, the card's route
 * takes the person's answer.
 * @covers KANBAN-ASK-WORKING-01
 */
import { beforeEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { collectNeedsYou } from "../attention/needs-you";
import { badgeCount } from "../attention/dock-badge";
import { OPEN_QUESTIONS_DDL } from "../db/test-schema";
import { recordAnswers } from "../services/card-questions";
import { listChatQuestions } from "../services/open-questions";
import { createTaskService } from "../services/tasks";
import type { RouteHandler } from "../types";
import { createGoalsRouter } from "./goals";
import { createTasksRouter } from "./tasks";
import { call, freshDb, makeCtx } from "./tasks-test-support";

const PERSON = { "X-Topics-Action-Origin": "interface" };
const TWO = [{ label: "Warm grey", recommended: true }, { label: "Cool grey" }];

let db: Database;
let frames: Array<{ type?: string; task?: { id: string; openQuestions?: unknown[] } }>;
let delivered: string[];
let board: RouteHandler;
let agent: RouteHandler;
let card: string;

beforeEach(async () => {
  db = freshDb();
  db.run(OPEN_QUESTIONS_DDL);
  frames = [];
  delivered = [];
  db.run("ALTER TABLE topics ADD COLUMN archived INTEGER NOT NULL DEFAULT 0");
  db.run("INSERT INTO topics (id) VALUES ('chat-1')");
  const ctx = Object.assign(makeCtx(db, frames, { "topic:chat-1": { projectPath: "/p/one", name: "one", topicId: "chat-1" } }), {
    broadcast: (m: never) => { frames.push(m); },
    errorResponse: (status: number, error: string) => new Response(JSON.stringify({ error }), { status }),
    machineStore: { get: () => null },
  });
  board = createTasksRouter(ctx, { onEnterTodo() {}, onLeaveTodo() {}, resume: async () => {}, deliverAnswers: async (id: string) => { delivered.push(id); } } as never);
  agent = createGoalsRouter(ctx);
  card = (await (await call(board, "POST", "/api/boards/pX/tasks", { text: "the palette", status: "in_progress" }))!.json()).id;
  db.run("UPDATE tasks SET assigned_topic_id = 'chat-1', dispatch_state = 'working' WHERE id = ?", [card]);
});

const ask = (question: string, options: unknown = TWO) => call(agent, "POST", "/api/sessions/topic:chat-1/open-questions", { question, class: "visual", options });
const answer = (answers: unknown, headers: HeadersInit = PERSON) => call(board, "POST", `/api/boards/pX/tasks/${card}/answers`, { answers }, headers);

describe("a question on a card", () => {
  test("is pinned on the card of the agent that asks, and the board hears it", async () => {
    const { question } = await (await ask("Warm or cool?"))!.json();
    expect(question.taskId).toBe(card);
    expect(frames.filter((f) => f.type === "task:updated").at(-1)?.task).toMatchObject({ id: card, openQuestions: [{ question: "Warm or cool?" }] });
  });

  test("without answers to pick, or without a pick, it is refused and says what is missing", async () => {
    for (const [options, why] of [[[], "2 to 6 options"], [[{ label: "Only" }], "2 to 6 options"], [[{ label: "A" }, { label: "B" }], "recommended: true"]] as const) {
      const refused = (await ask("Warm or cool?", options))!;
      expect(refused.status).toBe(400);
      expect((await refused.json()).error).toContain(why);
    }
    expect(createTaskService(db).get(card)!.task.openQuestions).toBeUndefined();
  });

  test("a person's answer is kept and handed to the dispatcher; an agent's is refused", async () => {
    const { question } = await (await ask("Warm or cool?"))!.json();
    const byAgent = (await answer([{ id: question.id, answer: "Cool grey" }], {}))!;
    expect(byAgent.status).toBe(403);
    expect(delivered).toEqual([]);

    const told = await (await answer([{ id: question.id, answer: "Cool grey" }]))!.json();
    expect(told).toMatchObject({ id: card, status: "in_progress", owedAnswers: [{ answer: "Cool grey" }] });
    expect(delivered).toEqual([card]);
    expect((await answer([{ id: question.id, answer: "Warm grey" }]))!.status).toBe(409);
  });

  test("two devices answer together: the second is refused and leaves no line in the thread", async () => {
    const { question } = await (await ask("Warm or cool?"))!.json();
    const other = (await (await ask("Big or small?", [{ label: "Big", recommended: true }, { label: "Small" }]))!.json()).question;
    // The first lands between the second's look at the question and its writing.
    expect(recordAnswers(db, [{ id: question.id, answer: "Cool grey" }], "first")).toBe(true);
    expect(recordAnswers(db, [{ id: other.id, answer: "Big" }, { id: question.id, answer: "Warm grey" }], "second")).toBe(false);
    expect(createTaskService(db).get(card)!.task).toMatchObject({ openQuestions: [{ id: other.id }], owedAnswers: [{ answer: "Cool grey" }] });

    const lines = () => createTaskService(db).get(card)!.comments.filter((c) => c.content.includes("Big or small?")).length;
    expect((await answer([{ id: other.id, answer: "Big" }, { id: question.id, answer: "Warm grey" }]))!.status).toBe(409);
    expect(lines()).toBe(0);
    expect((await answer([{ id: other.id, answer: "Small" }]))!.status).toBe(200);
    expect(lines()).toBe(1);
  });

  test("a card is a row for each question; its approval does not add one, and the phone counts the card once, the approval never", async () => {
    await ask("Warm or cool?");
    await ask("Which size?");
    const finished = (await (await call(board, "POST", "/api/boards/pX/tasks", { text: "a finished one", status: "in_progress" }))!.json()).id;
    db.run("UPDATE tasks SET status = 'review' WHERE id = ?", [finished]);
    db.run("INSERT INTO topics (id) VALUES ('chat-2')");
    db.run("INSERT INTO open_questions (id, topic_id, question, created_at) VALUES ('q-chat', 'chat-2', 'From a chat?', '2026-12-29T10:00:00Z')");
    const rows = () => collectNeedsYou({
      cards: createTaskService(db).cardsByIds([card, finished]), entries: [], snapshots: [], questions: listChatQuestions(db),
    });
    expect(rows().map((r) => [r.source, r.title, r.taskId])).toEqual(expect.arrayContaining([
      ["card", "Warm or cool?", card], ["card", "Which size?", card], ["card", "a finished one", finished], ["chat", "From a chat?", null],
    ]));
    // The card with its two questions, and the chat: the finished one asks nothing only the person can answer.
    expect(badgeCount("lit", rows(), Date.parse("2026-12-30T10:00:00Z"))).toBe(2);
    db.run("UPDATE tasks SET status = 'review' WHERE id = ?", [card]);
    expect(rows()).toHaveLength(4); // delivered with its questions open: still two things, not three
  });
});
