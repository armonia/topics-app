/**
 * The card's own chat (`tasks.topic_id`) is written by the bind of a chat made
 * for that card, follows its latest own run, and is never cleared by a requeue.
 * A chat borrowed from the blocking card (`reuse_blocker_context`) is not taken.
 *
 * @covers KANBAN-150
 */
import { test, expect } from "bun:test";
import { createTaskService } from "./tasks";
import { freshDb } from "./tasks-test-db";

const PID = "proj-topic-id";

function setup() {
  const db = freshDb();
  // The production index (migration 20261215223600): one chat, one card.
  db.run("CREATE UNIQUE INDEX idx_tasks_topic_id ON tasks(topic_id) WHERE topic_id IS NOT NULL");
  for (const id of ["chat-1", "chat-2", "chat-blocker"]) db.run("INSERT INTO topics (id) VALUES (?)", [id]);
  let n = 0;
  let clock = 0;
  const s = createTaskService(db, { now: () => new Date(Date.UTC(2026, 11, 15, 9, clock++)).toISOString(), uuid: () => `task-${++n}` });
  const topicOf = (id: string) => (db.query("SELECT topic_id, assigned_topic_id FROM tasks WHERE id = ?").get(id) as { topic_id: string | null; assigned_topic_id: string | null });
  return { db, s, topicOf };
}

test("a fresh launch makes the new chat the card's own, and a requeue does not clear it", () => {
  const { s, topicOf } = setup();
  const t = s.create({ projectId: PID, text: "feature" });
  s.bindTopic({ taskId: t.id, topicId: "chat-1", freshSession: true, ownChat: true });
  expect(topicOf(t.id)).toEqual({ topic_id: "chat-1", assigned_topic_id: "chat-1" });

  s.release({ taskId: t.id, requeue: true, reason: "di nuovo in coda" });
  expect(topicOf(t.id)).toEqual({ topic_id: "chat-1", assigned_topic_id: null });
  expect(s.get(t.id)?.task.topicId).toBe("chat-1");
});

test("the next own run moves the card's chat forward", () => {
  const { s, topicOf } = setup();
  const t = s.create({ projectId: PID, text: "feature" });
  s.bindTopic({ taskId: t.id, topicId: "chat-1", freshSession: true, ownChat: true });
  s.release({ taskId: t.id, requeue: true, reason: "di nuovo in coda" });
  s.bindTopic({ taskId: t.id, topicId: "chat-2", freshSession: true, ownChat: true });
  expect(topicOf(t.id).topic_id).toBe("chat-2");
});

test("running in the blocking card's chat does not take that chat", () => {
  const { s, topicOf } = setup();
  const blocker = s.create({ projectId: PID, text: "blocker" });
  s.bindTopic({ taskId: blocker.id, topicId: "chat-blocker", freshSession: true, ownChat: true });
  const blocked = s.create({ projectId: PID, text: "blocked" });
  // reuse_blocker_context: the launch binds the blocker's chat without ownChat.
  s.bindTopic({ taskId: blocked.id, topicId: "chat-blocker", freshSession: false, ownChat: false });
  expect(topicOf(blocked.id)).toEqual({ topic_id: null, assigned_topic_id: "chat-blocker" });
  expect(topicOf(blocker.id).topic_id).toBe("chat-blocker");
});

test("a chat another card already owns is never taken, and the bind does not throw", () => {
  const { s, topicOf } = setup();
  const a = s.create({ projectId: PID, text: "a" });
  s.bindTopic({ taskId: a.id, topicId: "chat-1", freshSession: true, ownChat: true });
  const b = s.create({ projectId: PID, text: "b" });
  expect(() => s.bindTopic({ taskId: b.id, topicId: "chat-1", freshSession: true, ownChat: true })).not.toThrow();
  expect(topicOf(b.id).topic_id).toBeNull();
  expect(topicOf(a.id).topic_id).toBe("chat-1");
});

test("a borrowed chat is not taken even when nobody owns it yet (a blocker from before the column)", () => {
  const { s, db, topicOf } = setup();
  const blocker = s.create({ projectId: PID, text: "blocker" });
  // An older card: it ran in chat-blocker but never got its own chat recorded.
  db.run("UPDATE tasks SET assigned_topic_id = 'chat-blocker' WHERE id = ?", [blocker.id]);
  const blocked = s.create({ projectId: PID, text: "blocked" });
  s.bindTopic({ taskId: blocked.id, topicId: "chat-blocker", freshSession: false, ownChat: false });
  expect(topicOf(blocked.id).topic_id).toBeNull();
});
