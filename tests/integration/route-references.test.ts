/**
 * A writing route that is handed a reference nothing answers to refuses it,
 * instead of leaving a row, a file or a state behind for it.
 *
 * @covers ROUTE-ACCESS-02
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setupTestDataDir, cleanupTestDataDir, createTestAppContext, testTmpDir } from "./helpers";
import type { AppContext, RouteHandler } from "../../server/types";

const ROOT = testTmpDir("route-references");
const home = mkdtempSync(join(tmpdir(), "route-references-home-"));
let ctx: AppContext;

beforeAll(async () => {
  setupTestDataDir(join(ROOT, "data"));
  ctx = await createTestAppContext();
  ctx.saveSingleTopic({
    id: "refs", name: "refs", slug: "refs", color: "blue", icon: "chat", archived: false, type: "chat", parentId: null, links: [], sessionKey: "topic:refs",
    systemPrompt: "", contextFiles: [], pinnedMessages: [], createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
  } as unknown as Parameters<AppContext["saveSingleTopic"]>[0]);
  ctx.saveLocalMessages("topic:refs", [{ id: "refs-u1", role: "user", content: "q", timestamp: new Date().toISOString() }]);
});

afterAll(() => {
  rmSync(home, { recursive: true, force: true });
  cleanupTestDataDir(ROOT);
});

async function send(router: RouteHandler, method: string, path: string, body?: unknown): Promise<number> {
  const url = new URL(`http://127.0.0.1:3333${path}`);
  const req = new Request(url, {
    method,
    headers: { "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return (await router(req, url, url.pathname, method))!.status;
}

const count = (sql: string) => (ctx.db.query(sql).get() as { n: number }).n;

describe("a write on something that does not exist is refused", () => {
  test("a transcript is not imported under a chat key that names no chat", async () => {
    const { createTranscriptImportRouter } = await import("../../server/routes/transcript-import");
    const dir = join(home, ".claude", "projects", "p");
    mkdirSync(dir, { recursive: true });
    const file = join(dir, "s.jsonl");
    writeFileSync(file, `${JSON.stringify({ type: "user", uuid: "u", timestamp: new Date().toISOString(), message: { role: "user", content: "hi" } })}\n`);
    const router = createTranscriptImportRouter(ctx, { home });
    const status = await send(router, "POST", "/api/transcripts/import", { provider: "claude-code", path: file, sessionKey: "topic:ghost" });
    expect(status).toBe(404);
    expect(count("SELECT COUNT(*) AS n FROM messages WHERE session_key = 'topic:ghost'")).toBe(0);
    // Its own `external:` key is still the way to measure a transcript.
    expect(await send(router, "POST", "/api/transcripts/import", { provider: "claude-code", path: file })).toBe(200);
  });

  test("a branch index no message has is not made the active one", async () => {
    const { createBranchesRouter } = await import("../../server/routes/branches");
    const router = createBranchesRouter(ctx);
    for (const branchIndex of [999, "x"]) {
      expect(await send(router, "POST", "/api/messages/refs-u1/switch-branch", { branchIndex })).toBe(404);
    }
    expect(count("SELECT COUNT(*) AS n FROM active_branches WHERE session_key = 'topic:refs'")).toBe(0);
    expect(await send(router, "POST", "/api/messages/refs-u1/switch-branch", { branchIndex: 0 })).toBe(200);
  });

  test("a message of no chat cannot be pinned, one of this chat can", async () => {
    const { createTopicsRouter } = await import("../../server/routes/topics");
    const router = createTopicsRouter(ctx);
    expect(await send(router, "PATCH", "/api/topics/refs", { pinnedMessages: ["ghost"] })).toBe(400);
    expect(ctx.getTopicById("refs")!.pinnedMessages ?? []).toEqual([]);
    expect(await send(router, "PATCH", "/api/topics/refs", { pinnedMessages: ["refs-u1"] })).toBe(200);
  });

  test("a handoff is not left for a card that does not exist", async () => {
    const { createMemoryStoresRouter } = await import("../../server/routes/memory-stores");
    const router = createMemoryStoresRouter(ctx);
    expect(await send(router, "POST", "/api/handoffs", { toCard: "ghost", body: "x" })).toBe(404);
    expect(count("SELECT COUNT(*) AS n FROM handoffs")).toBe(0);
  });

  test("archiving a memory card that is not there writes no ARCHIVE.md", async () => {
    const { archiveCard } = await import("../../server/memory/stores");
    const store = mkdtempSync(join(home, "store-"));
    expect(() => archiveCard(store, "ghost.md")).toThrow("unknown card");
    expect(existsSync(join(store, "ARCHIVE.md"))).toBe(false);
  });

  test("a card or a chat that does not exist cannot be shared", async () => {
    const { createAuthRouter } = await import("../../server/routes/auth");
    const router = createAuthRouter({
      ...ctx,
      relayConfig: () => ({ baseUrl: "https://relay.invalid" }),
      requestIdentity: () => null,
    } as unknown as AppContext);
    for (const resourceType of ["task", "topic"]) {
      expect(await send(router, "POST", "/api/auth/share-links", { resourceType, resourceId: "ghost" })).toBe(404);
    }
    expect(count("SELECT COUNT(*) AS n FROM share_links")).toBe(0);
    expect(await send(router, "POST", "/api/auth/share-links", { resourceType: "topic", resourceId: "refs" })).toBe(200);
  });

  test("`0junk` is not the first checkpoint", async () => {
    const { createCheckpointsRouter } = await import("../../server/routes/checkpoints");
    const dir = join(ctx.STATE_DIR, "checkpoints");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "refs.json"), JSON.stringify([{ messageCount: 0, createdAt: new Date().toISOString() }]));
    const router = createCheckpointsRouter(ctx);
    for (const what of ["plan", "rollback"]) {
      expect(await send(router, "POST", `/api/topics/refs/checkpoints/0junk/${what}`, {})).toBe(404);
    }
    expect(count("SELECT COUNT(*) AS n FROM messages WHERE session_key = 'topic:refs'")).toBe(1);
  });
});
