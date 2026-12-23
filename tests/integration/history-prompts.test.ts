/**
 * POST /api/history-prompts on the real store: the person's prompts of the
 * active branch, numbered as the history numbers them.
 *
 * @covers CHAT-MYPROMPTS-01
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { cleanupTestDataDir, createTestAppContext, setupTestDataDir, testTmpDir } from "./helpers";
import type { AppContext, RouteHandler, StoredMessage } from "../../server/types";
import type { PromptEntry } from "../../shared/prompt-index";
import { isGuestAllowedPath } from "../../server/lib/grants";

const ROOT = testTmpDir("history-prompts");
const KEY = "topic:history-prompts";
let ctx: AppContext;

async function post(router: RouteHandler, path: string, body: unknown) {
  const url = new URL(`http://h${path}`);
  const res = (await router(new Request(url, { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json" } }), url, path, "POST"))!;
  return { status: res.status, json: await res.json() };
}
async function prompts(body: Record<string, unknown>) {
  const { createHistoryPromptsRouter } = await import("../../server/routes/history");
  return post(createHistoryPromptsRouter(ctx), "/api/history-prompts", body);
}

beforeAll(async () => {
  setupTestDataDir(join(ROOT, "data"));
  ctx = await createTestAppContext();
  const msgs: StoredMessage[] = [];
  let parentId: string | null = null;
  const push = (id: string, role: "user" | "assistant", content: string, blocks?: StoredMessage["blocks"]) => {
    msgs.push({ id, role, content, timestamp: new Date(1_760_000_000_000 + msgs.length * 1000).toISOString(), parentId, ...(blocks ? { blocks } : {}) });
    parentId = id;
  };
  push("u1", "user", "[Attached file: /tmp/foto.png]\nprima domanda");
  push("a1", "assistant", "risposta");
  push("m1", "user", "Objective still open", [{ kind: "goal-nudge", attempt: 1 }]);
  push("m2", "user", "Il limite d'uso è passato: riprendi esattamente da dove ti eri fermato, senza rifare");
  push("m3", "user", "ho finito io", [{ kind: "agent-message" }]);
  push("u2", "user", `seconda ${"parola ".repeat(60)}fine`);
  push("a2", "assistant", "risposta");
  // Another version of the last question, on a branch nobody is looking at.
  msgs.push({ id: "dead", role: "user", content: "versione vecchia", timestamp: new Date(1_760_000_100_000).toISOString(), parentId: "a1", branchIndex: 1 } as StoredMessage);
  ctx.saveLocalMessages(KEY, msgs);
});
afterAll(async () => { await cleanupTestDataDir(ROOT); });

describe("POST /api/history-prompts", () => {
  test("lists what the person typed on the active branch, one short line each", async () => {
    const r = await prompts({ sessionKey: KEY });
    expect(r.status).toBe(200);
    const list = (r.json as { prompts: PromptEntry[] }).prompts;
    expect(list.map((p) => [p.id, p.n])).toEqual([["u1", 1], ["u2", 2]]);
    expect(list[0]!.text).toBe("prima domanda");
    expect(list[1]!.text.length).toBeLessThanOrEqual(120);
    expect(list[0]!.at).toBe(1_760_000_000_000);
  });

  test("the numbers are those the history stamps on the bubbles", async () => {
    const { createHistoryRouter } = await import("../../server/routes/history");
    const router = createHistoryRouter(ctx, {
      matchHistoryRoute: (p) => (p.startsWith("/api/history/") ? decodeURIComponent(p.slice("/api/history/".length)) : null),
      providerForSessionKey: () => { throw new Error("local only"); },
    });
    for (const limit of [0, 40]) {
      const { json } = await post(router, `/api/history/${encodeURIComponent(KEY)}`, { limit });
      const stamped = (json as { messages: Array<{ id: string; promptNumber?: number }> }).messages.filter((m) => m.promptNumber).map((m) => [m.id, m.promptNumber]);
      expect(stamped).toEqual([["u1", 1], ["u2", 2]]);
    }
  });

  test("one prompt whole, only from its own chat", async () => {
    expect((await prompts({ sessionKey: KEY, id: "u2" })).json).toEqual({ text: expect.stringMatching(/fine$/) });
    expect((await prompts({ sessionKey: "topic:other", id: "u2" })).status).toBe(404);
  });

  test("no key is refused, and a guest never reaches the route", async () => {
    expect((await prompts({})).status).toBe(400);
    expect(isGuestAllowedPath("/api/history-prompts")).toBe(false);
  });
});
