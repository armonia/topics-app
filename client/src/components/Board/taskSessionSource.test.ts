/**
 * The drawer keeps a card's conversation after the run's binding is gone.
 * @covers KANBAN-150
 */
import { test, expect } from "bun:test";
import { taskSessionTopicId } from "./taskSessionSource";

test("a running card reads the chat of the run going on now", () => {
  expect(taskSessionTopicId({ assignedTopicId: "run-2", topicId: "run-1" })).toBe("run-2");
});

test("a requeued, parked or done card still reads its own chat", () => {
  expect(taskSessionTopicId({ assignedTopicId: null, topicId: "own" })).toBe("own");
});

test("a card that never had a chat reads none", () => {
  expect(taskSessionTopicId({ assignedTopicId: null, topicId: null })).toBeNull();
  expect(taskSessionTopicId({ assignedTopicId: null })).toBeNull();
  expect(taskSessionTopicId(null)).toBeNull();
});
