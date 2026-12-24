/**
 * The verdict follows the real routes: a question answered, a goal closed and a
 * background command that ends are announced by whoever changes them, and the
 * server's one broadcast hands the frame to the close states.
 *
 * @covers CHAT-CLOSE-02
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { cleanupTestDataDir, createTestAppContext, PROJECT_ROOT, setupTestDataDir, testTmpDir } from "../../tests/integration/helpers";
import { DEFAULT_CLOSE_PHRASES } from "../../shared/close-phrase";
import type { WSCloseStateUpdatedMessage } from "../../shared/close-state";
import { createGoalsRouter } from "../routes/goals";
import { openQuestionAnswerLead } from "../../shared/open-questions";
import type { OutboundMessage } from "../../shared/ws-outbound";
import type { Topic } from "../types";
import { createAppContext } from "../utils";
import { startCloseStates } from "./service";

const ROOT = testTmpDir("close-state-live");
beforeAll(() => setupTestDataDir(`${ROOT}/data`));
afterAll(() => cleanupTestDataDir(ROOT));

test("answering, closing a goal and a command that ends each reach the windows by themselves", async () => {
  const ctx = await createTestAppContext();
  // The helper silences this door; the wiring under test is the real one, on the same test database.
  const { broadcastToAll } = createAppContext(PROJECT_ROOT);
  const at = new Date().toISOString();
  ctx.saveSingleTopic({ id: "t1", name: "Chat", slug: "chat", parentId: null, links: [], sessionKey: "topic:live", color: "#5865f2", icon: "MessageSquare", createdAt: at, updatedAt: at, archived: false } as Topic);
  ctx.appendLocalMessage("topic:live", "user", "Go");
  ctx.appendLocalMessage("topic:live", "assistant", "Delivered. You can close this.");
  const phases: string[] = [];
  let working = false;
  const states = startCloseStates({ db: ctx.db, phrases: () => DEFAULT_CLOSE_PHRASES, working: () => working, coalesceMs: 0, broadcast: (m: WSCloseStateUpdatedMessage) => phases.push([m.state?.phase, ...(m.state?.waits ?? []).map((w) => w.kind)].join(" ")) });
  const router = createGoalsRouter(ctx);
  /** Until the windows hear of one more change; the assertions below say which. */
  let heard = 0;
  const told = async () => {
    for (let i = 0; i < 200 && phases.length === heard; i++) await Bun.sleep(10);
    heard = phases.length;
  };
  const call = async (method: string, path: string, body?: unknown) => {
    const url = new URL(`http://topics.test${path}`);
    const res = await router(new Request(url, { method, ...(body ? { body: JSON.stringify(body), headers: { "content-type": "application/json" } } : {}) }), url, path, method);
    expect(res?.ok).toBe(true);
    await told();
    return (await res!.json()) as Record<string, unknown>;
  };
  try {
    states.refresh();
    expect(states.published("t1")?.phase).toBe("closable");

    await call("POST", "/api/sessions/topic:live/open-questions", { question: "Keep the cache?" });
    const q = ctx.db.query("SELECT id, question FROM open_questions").get() as { id: string; question: string };
    // Storing the answer closes the question (OPENQ-09): what is missing now is the agent's reply.
    ctx.appendLocalMessage("topic:live", "user", `${openQuestionAnswerLead(q)} Yes`);
    await told();
    expect(phases).toEqual(["waiting question", "waiting answer"]);
    ctx.appendLocalMessage("topic:live", "assistant", "Kept. You can close this.");
    broadcastToAll({ type: "stream:end", topicId: "t1", sessionKey: "topic:live" } as OutboundMessage);
    await told();
    expect(phases.splice(0)).toEqual(["waiting question", "waiting answer", "closable"]);
    heard = 0;

    await call("PUT", "/api/topics/t1/goal", { content: "Ship it" });
    await call("DELETE", "/api/topics/t1/goal");
    expect(phases.splice(0)).toEqual(["waiting goal", "closable"]);
    heard = 0;

    for (working of [true, false]) {
      broadcastToAll({ type: "background:changed", topicId: "t1", sessionKey: "topic:live" });
      await told();
    }
    expect(phases).toEqual(["working", "closable"]);
  } finally {
    states.stop();
  }
});
