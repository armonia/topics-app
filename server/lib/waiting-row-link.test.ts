/**
 * The row of a waiting message and its link with the chat's line are one write:
 * the insert links them, so a server that dies right after it sends the message
 * again on that row instead of finding its key taken.
 *
 * @covers CHAT-QUEUE-10
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { cleanupTestDataDir, createTestAppContext, setupTestDataDir, testTmpDir } from "../../tests/integration/helpers";
import type { AppContext } from "../types";
import { attachWaitingStore, bindWire, forgetWaitingMessages, joinLine, storedLine } from "./waiting-messages";

const dir = testTmpDir("waiting-row-link");
let ctx: AppContext;

beforeAll(async () => {
  setupTestDataDir(dir);
  ctx = await createTestAppContext();
  attachWaitingStore(ctx.db);
});

afterAll(() => {
  forgetWaitingMessages();
  attachWaitingStore(null);
  cleanupTestDataDir(dir);
});

test("inserting the row links it, and a later save of the line keeps the link", () => {
  const sessionKey = "topic:link";
  joinLine(sessionKey, { id: "w1", key: "k1", text: "hello", author: null, sender: {}, body: {} });
  const row = ctx.appendLocalMessage(sessionKey, "user", "hello", undefined, undefined, "k1");
  expect(storedLine().map((s) => s.waiting.row)).toEqual([row.id]);
  // Memory has not heard of the row yet: its next write does not undo it.
  bindWire(sessionKey, "k1", { uuid: "u1", meta: {} });
  expect(storedLine().map((s) => [s.waiting.row, s.waiting.wire?.uuid])).toEqual([[row.id, "u1"]]);
});
