/**
 * @covers KANBAN-REVIEW-OPTIONS-01
 */
import { beforeEach, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { parseTaskPatch } from "../routes/task-patch";
import { createTaskService } from "./tasks";
import { freshDb, PID } from "./tasks-test-db";

const ASK = "Merge without the check, or fix the payment first?";
const OPTIONS = ["Merge without the check (recommended)", "Fix the payment, then retry"];

let db: Database;
beforeEach(() => {
  db = freshDb();
  db.run("INSERT INTO topics (id) VALUES ('topic-worker')");
});

function delivered(patch: Record<string, unknown>) {
  const svc = createTaskService(db);
  const t = svc.create({ projectId: PID, text: "worked card", status: "todo", createdBy: "agent:api", priority: 1, description: "bar" });
  db.run("UPDATE tasks SET status = 'in_progress', assigned_topic_id = 'topic-worker', dispatch_state = 'working' WHERE id = ?", [t.id]);
  const card = svc.update({ taskId: t.id, actor: "agent", by: "worker", agentTopicId: "topic-worker", patch: { status: "review", summary: "done", ...patch } });
  return { svc, card };
}

test("a delivery keeps the answers of its question, and the card reads them back", () => {
  const { svc, card } = delivered({ humanAsk: ASK, humanAskOptions: OPTIONS });
  expect(card.humanAskOptions).toEqual(OPTIONS);
  expect(svc.get(card.id, { projectId: PID })!.task.humanAskOptions).toEqual(OPTIONS);
});

test("another question drops the old buttons, and so does work going on", () => {
  const { svc, card } = delivered({ humanAsk: ASK, humanAskOptions: OPTIONS });
  // Rewritten by a writer that knows nothing of options.
  db.run("UPDATE tasks SET human_ask = 'Something else?' WHERE id = ?", [card.id]);
  expect(svc.get(card.id, { projectId: PID })!.task.humanAskOptions).toBeUndefined();
  const again = svc.update({ taskId: card.id, actor: "agent", by: "worker", agentTopicId: "topic-worker", patch: { humanAsk: ASK } });
  expect(again.humanAskOptions, "the same words asked again without answers").toBeUndefined();
});

test("options without a question, one answer alone and a paragraph are refused", () => {
  const refused = (body: Record<string, unknown>) => {
    const parsed = parseTaskPatch(body, "agent");
    return parsed.ok ? [] : parsed.errors.map((e) => e.field);
  };
  expect(refused({ human_ask_options: OPTIONS })).toEqual(["human_ask_options"]);
  expect(refused({ human_ask: ASK, human_ask_options: ["Yes"] })).toEqual(["human_ask_options"]);
  expect(refused({ human_ask: ASK, human_ask_options: ["Yes", "two\nlines"] })).toEqual(["human_ask_options"]);
  expect(refused({ human_ask: ASK, human_ask_options: "Yes, No" })).toEqual(["human_ask_options"]);
  expect(refused({ human_ask: ASK, human_ask_options: OPTIONS })).toEqual([]);
});
