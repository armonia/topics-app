/**
 * The card's line is written while the turn that opened the card is still
 * running, so it sits under the report. It must not take the report's place as
 * the chat's last word: how the work ended is still read from the report.
 *
 * @covers KANBAN-103
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { cleanupTestDataDir, createTestAppContext, setupTestDataDir, testTmpDir } from "../../tests/integration/helpers";
import { readFollowUp, readTail } from "../close-state/reader";
import { DEFAULT_CLOSE_PHRASES } from "../../shared/close-phrase";
import type { Topic } from "../types";
import { confirmCardOrigin } from "./card-origin-notice";
import { lastAssistantMessages } from "./finished-session-archive";

const ROOT = testTmpDir("card-origin-final");
beforeAll(() => setupTestDataDir(`${ROOT}/data`));
afterAll(() => cleanupTestDataDir(ROOT));

const REPORT = "The fix is on the branch and the tests pass. You can close this.";

test("a card born mid-turn leaves the report as the chat's last word", async () => {
  const ctx = await createTestAppContext();
  const at = new Date().toISOString();
  ctx.saveSingleTopic({ id: "t1", name: "Chat", slug: "chat", parentId: null, links: [], sessionKey: "topic:born", color: "#5865f2", icon: "MessageSquare", createdAt: at, updatedAt: at, archived: false } as Topic);
  ctx.appendLocalMessage("topic:born", "user", "Open a card for it");
  const turn = ctx.createPartialMessage("topic:born", "assistant");

  confirmCardOrigin({ db: ctx.db, broadcast: () => {}, recordActivity: () => {} }, {
    taskId: "task-1", projectId: "p1", title: "Fix the login", createdBy: "agent:session", sessionKey: "topic:born", topicId: "t1",
  });
  ctx.updateLastMessage("topic:born", { content: REPORT, partial: false, latencyMs: 10, endReason: "done" }, { rowId: turn.id });

  const tail = readTail(ctx.db, "topic:born", DEFAULT_CLOSE_PHRASES);
  expect(tail.phrase.verdict).toBe("closable");
  expect(tail.phraseIsLast).toBe(true);
  expect(tail.stands).toBe(true);
  expect(lastAssistantMessages(ctx.db).map((c) => c.lastText)).toEqual([REPORT]);
  // The line is neither an answer to the end-of-work turn nor the lack of one.
  expect(readFollowUp(ctx.db, "topic:born", null, DEFAULT_CLOSE_PHRASES)).toBe("missing");
  // It is still in the chat, with its link.
  expect(ctx.loadLocalMessages("topic:born").at(-1)?.content).toContain("](/task/task-1)");
});
