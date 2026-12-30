/**
 * THE BOARD'S CARD ANSWERS AN AGENT THAT IS STOPPED ON ITS QUESTION. The card sends an answer through the review route;
 * a resume there waits for the end of the turn, and that turn waits for the answer.
 *
 * @covers KANBAN-REVIEW-DECIDE-01
 */
import { expect, test } from "bun:test";
import { answersText } from "../../shared/board";
import { cancelAsk, waitForAnswer } from "../lib/ask-user-bridge";
import { topicSessionKey } from "../services/agent-census";
import { _resetRoutedAsks, pendingRoutedAsk, routeAskToTaskThread } from "../services/board-ask-routing";
import { createTasksRouter } from "./tasks";
import { call, freshDb, makeCtx } from "./tasks-test-support";

test("an answer from a card in review reaches the agent that waits for it; a reviewer's send-back does not", async () => {
  const db = freshDb();
  db.run("INSERT INTO topics (id) VALUES ('top-wait')");
  const resumed: string[] = [];
  const r = createTasksRouter(makeCtx(db, []), { onEnterTodo() {}, onLeaveTodo() {}, resume: async (id: string) => { resumed.push(id); } } as any);
  const card = await (await call(r, "POST", "/api/boards/pX/tasks", { text: "asks two things", status: "in_progress" }))!.json();
  db.prepare("UPDATE tasks SET assigned_topic_id = 'top-wait', status = 'review' WHERE id = ?").run(card.id);
  _resetRoutedAsks();
  const session = topicSessionKey("top-wait");
  const questions = [{ header: "when", question: "When?", options: ["At 18", "At 9"] }, { header: "who", question: "New ones too?", options: ["Yes", "No"] }];
  const comment = (a: { taskId: string; content: string }) => {
    db.prepare("INSERT INTO task_comments (id, task_id, author, content, kind, created_at) VALUES ('q-wait', ?, 'agent:top-wait', ?, 'comment', ?)").run(a.taskId, a.content, new Date().toISOString());
    return "q-wait";
  };
  routeAskToTaskThread({ db, comment, deliver: () => true }, { sessionKey: session, questions });
  const waiting = waitForAnswer(session, { timeoutMs: 5_000 });
  const text = answersText([{ question: "When?", answer: "At 9" }, { question: "New ones too?", answer: "No" }]);
  const told = await (await call(r, "POST", `/api/boards/pX/tasks/${card.id}/review`, { decision: "reject", comment: text }, { "X-Topics-Action-Origin": "interface" }))!.json();
  expect(await waiting).toEqual({ when: "At 9", who: "No" });
  expect([told.status, resumed, pendingRoutedAsk(card.id)]).toEqual(["review", [], null]);
  const after = await (await call(r, "GET", `/api/boards/pX/tasks/${card.id}`))!.json();
  expect(after.comments.filter((c: { author: string }) => c.author === "user").map((c: { content: string }) => c.content)).toEqual([text]);

  // With nobody waiting any more the same call is a send-back, as before.
  db.run("DELETE FROM task_comments WHERE id = 'q-wait'");
  routeAskToTaskThread({ db, comment, deliver: () => true }, { sessionKey: session, questions });
  await call(r, "POST", `/api/boards/pX/tasks/${card.id}/review`, { decision: "reject", comment: "the tests are red" });
  expect(pendingRoutedAsk(card.id), "an unmarked caller is not the person").not.toBeNull();
  expect(resumed).toEqual([card.id]);
  _resetRoutedAsks();
  cancelAsk(session, "end of test");
});
