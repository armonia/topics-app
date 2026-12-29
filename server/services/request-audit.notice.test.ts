/**
 * The line of the request check is a machine row whatever ended it: written the
 * way the server writes it, it takes back a chat's word that it can be closed.
 *
 * @covers KANBAN-REVIEW-REQUESTS-03
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { cleanupTestDataDir, createTestAppContext, setupTestDataDir, testTmpDir } from "../../tests/integration/helpers";
import { createCloseStates } from "../close-state/service";
import { DEFAULT_CLOSE_PHRASES } from "../../shared/close-phrase";
import type { Topic } from "../types";

const ROOT = testTmpDir("request-audit-notice");
beforeAll(() => setupTestDataDir(`${ROOT}/data`));
afterAll(() => cleanupTestDataDir(ROOT));

test("a chat declared closable is not archivable once the line is in it, question mark or not", async () => {
  const ctx = await createTestAppContext();
  const at = new Date().toISOString();
  ctx.saveSingleTopic({ id: "t1", name: "Chat", slug: "chat", parentId: null, links: [], sessionKey: "topic:audit", color: "#5865f2", icon: "MessageSquare", createdAt: at, updatedAt: at, archived: false } as Topic);
  ctx.appendLocalMessage("topic:audit", "user", "Add the button and the export.");
  ctx.appendLocalMessage("topic:audit", "assistant", "The button is in. You can close this.");
  const states = createCloseStates({
    db: ctx.db, phrases: () => DEFAULT_CLOSE_PHRASES, working: () => false, closingHook: () => () => "none",
    broadcast: () => {}, cardChanged: () => {}, coalesceMs: 0,
  });
  const archivable = () => { states.noteFrame({ type: "message:new", topicId: "t1" }); states.refresh(); return states.verdicts().get("t1")?.archivable; };
  try {
    states.declare("topic:audit", { state: "closable", reason: "done" });
    expect(archivable()).toBe(true);
    await Bun.sleep(5);
    const line = "Still open: the export.";
    ctx.appendLocalMessage("topic:audit", "assistant", line, undefined, [{ kind: "request-audit", text: line }]);
    expect(archivable()).toBe(false);
  } finally { states.stop(); }
});
