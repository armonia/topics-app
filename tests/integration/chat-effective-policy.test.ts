/**
 * A turn plans, and its plan waits for the person, by the policy IN FORCE: a
 * stored «yolo» level left on a chat whose default is ask must not let the turn
 * out of the plan, neither at its start (the plan block in the context) nor at
 * its end (the approval question). Real chat route, real `createAppContext`.
 *
 * @covers PERMPOL-01, CHAT-QUEUE-07
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { cleanupTestDataDir, createTestAppContext, setupTestDataDir, testTmpDir } from "./helpers";
import { setGlobalPolicy } from "../helpers/permission-policy-db";
import { slackMs } from "../helpers/time-slack";
import { planModeContent } from "../../server/context/assemble";
import type { AIProvider, StreamHandler } from "../../server/providers/types";
import { createChatRouter } from "../../server/routes/chat";
import type { AppContext, ContentBlock, Topic } from "../../server/types";
import { decodeCol } from "../../shared/message-blob";

const ROOT = testTmpDir("chat-effective-policy");
const WORKSPACE = testTmpDir("chat-effective-policy-ws");
let ctx: AppContext;
beforeAll(async () => { setupTestDataDir(`${ROOT}/data`); ctx = await createTestAppContext(); });
afterAll(() => cleanupTestDataDir(ROOT));

const until = async (ready: () => boolean): Promise<void> => {
  const deadline = Date.now() + slackMs(5_000);
  while (!ready() && Date.now() < deadline) await Bun.sleep(25);
};

/** One turn that ends on an unanswered `ExitPlanMode`: was it asked to plan, and how did the plan end up? */
async function turn(name: string, level: Topic["autonomyLevel"], defaultPolicy: string): Promise<{ askedToPlan: boolean; planStatus: string | undefined }> {
  setGlobalPolicy(ctx.db as never, defaultPolicy);
  const sessionKey = `topic:${name}`;
  const now = new Date().toISOString();
  ctx.saveSingleTopic({
    id: `t-${name}`, name, slug: name, parentId: null, links: [], sessionKey, color: "#5865f2", icon: "MessageSquare",
    createdAt: now, updatedAt: now, archived: false, provider: "claude-code", autonomyLevel: level,
  } as Topic);

  let handler: StreamHandler | undefined;
  let sent: string | undefined;
  const provider = {
    name: "claude-code", capabilities: new Set(["streaming"]), contextStrategy: "history-aware",
    get connected() { return true; },
    registerStreamHandler: (_sk: string, _rid: string | undefined, h: StreamHandler) => { handler = h; },
    unregisterStreamHandler: () => {},
    sendChat: (_sk: string, message: string, _h: StreamHandler, options: unknown) => { sent = JSON.stringify([message, options]); return new Promise(() => {}); },
    defaultModel: () => "fake-model", abort: async () => {}, start: () => {}, stop: () => {},
    complete: async () => ({ content: "" }),
  } as unknown as AIProvider;
  const router = createChatRouter(ctx, {
    resolveProvider: () => provider, detectLocalhostAutoNav: () => {}, bindTopicToProject: () => {},
    resolveProjectRef: () => null, getProjectIdForTopic: () => null, getWorkspaceProjects: () => [],
    autoBindProject: () => {}, watchSessionForSubagents: () => {}, updateUnreadCount: () => {},
    browserNavigatedTopics: new Set<string>(), WORKSPACE_DIR: WORKSPACE,
  } as never);
  const url = new URL("http://topics.test/api/chat");
  const response = await router(new Request(url, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ sessionKey, messages: [{ role: "user", content: "do it" }] }),
  }), url, url.pathname, "POST");
  expect(response?.status).toBe(200);
  response?.body?.cancel().catch(() => {});
  await until(() => sent !== undefined && handler !== undefined);

  const rowId = ctx.isStreaming(sessionKey)!.messageId;
  handler!.onToolStart("toolu_plan", "ExitPlanMode", { plan: "# Plan\n\n1. Read the files" } as never);
  handler!.onDone({ content: [] } as never);
  await until(() => !ctx.isStreaming(sessionKey));
  const row = ctx.db.query("SELECT blocks FROM messages WHERE id = ?").get(rowId) as { blocks: unknown };
  const blocks = JSON.parse(decodeCol(row.blocks as never) ?? "[]") as ContentBlock[];
  const plan = blocks.flatMap((b) => (b.kind === "tool" ? [b.toolCall] : [])).find((c) => c.id === "toolu_plan");
  return { askedToPlan: sent!.includes(planModeContent().split("\n")[0]!), planStatus: plan?.status };
}

describe("a turn follows the policy in force, not the stored level", () => {
  test("a leftover yolo level under an ask default: the turn plans and its plan waits", async () => {
    expect(await turn("yolo-under-ask", "yolo", "ask")).toEqual({ askedToPlan: true, planStatus: "waiting_for_input" });
  });

  test("a leftover ask level under a yolo default: no plan, no question", async () => {
    const seen = await turn("ask-under-yolo", "ask", "yolo");
    expect(seen.askedToPlan).toBe(false);
    expect(seen.planStatus).toBeDefined();
    expect(seen.planStatus).not.toBe("waiting_for_input");
  });
});
