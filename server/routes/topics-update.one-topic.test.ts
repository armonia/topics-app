/**
 * PATCH /api/topics/:id READS ONE TOPIC, NOT ALL OF THEM.
 *
 * `[LAG]` 16/12/2026: `loadTopics@topics-update.ts:50` in the profiles of the
 * stalls at load1 6-63. The PATCH rebuilt every topic with its relations
 * (~470 ms in production) to change one. Now it reads the topic by id and the
 * cycle check walks the `parent_id` column only.
 *
 * Mutation: put `loadTopics()` back in the route and the first test fails on
 * the throwing stub; drop the ancestor walk and the cycle test returns 200.
 *
 * @covers DBSLOW-05
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { cleanupTestDataDir, createTestAppContext, setupTestDataDir, testTmpDir } from "../../tests/integration/helpers";
import { createTopicsRouter } from "./topics";
import { getDatabase } from "../db";
import { parentIdOf } from "./topics-update";
import type { Topic } from "../types";

const ROOT = testTmpDir("topics-update-one-topic");
beforeAll(() => setupTestDataDir(`${ROOT}/data`));
afterAll(() => cleanupTestDataDir(ROOT));

async function rig(prefix: string) {
  const ctx = await createTestAppContext();
  const broadcasts: Array<{ type: string; topic?: Topic }> = [];
  (ctx as unknown as { broadcastToAll: (m: unknown) => void }).broadcastToAll = (m) => { broadcasts.push(m as { type: string; topic?: Topic }); };
  const now = new Date().toISOString();
  const make = (name: string, parentId: string | null) => {
    const topic = {
      id: `${prefix}-${name}`, name, slug: name, parentId, links: [], sessionKey: `topic:${prefix}-${name}`,
      color: "#5865f2", icon: "MessageSquare", createdAt: now, updatedAt: now, archived: false,
    } as Topic;
    ctx.saveSingleTopic(topic);
    return topic;
  };
  // a <- b <- c: c is a grandchild of a.
  const a = make("a", null);
  const b = make("b", a.id);
  const c = make("c", b.id);
  // Any reader of the whole table on this path is the regression.
  (ctx as unknown as { loadTopics: () => never }).loadTopics = () => { throw new Error("PATCH read every topic"); };
  const router = createTopicsRouter(ctx);
  const patch = async (id: string, body: Record<string, unknown>) => {
    const url = new URL(`http://topics.test/api/topics/${id}`);
    const req = new Request(url.toString(), {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    return (await router(req, url, url.pathname, "PATCH")) as Response;
  };
  return { ctx, a, b, c, patch, broadcasts };
}

describe("PATCH /api/topics/:id", () => {
  test("renames a topic without reading the whole table, and broadcasts it", async () => {
    const h = await rig("rename");
    const res = await h.patch(h.b.id, { name: "renamed" });
    expect(res.status).toBe(200);
    const body = (await res.json()) as Topic;
    expect(body.name).toBe("renamed");
    expect(body.parentId).toBe(h.a.id);
    expect(h.ctx.getTopicById(h.b.id)?.name).toBe("renamed");
    const sent = h.broadcasts.find((m) => m.type === "topic:updated");
    expect(sent?.topic?.id).toBe(h.b.id);
    expect(sent?.topic?.name).toBe("renamed");
    expect(sent?.topic?.isGlobalOrchestrator).toBeUndefined();
  });

  // @covers CHANNELS-MODEL-01
  test("`activity: false` changes the chat without moving its last update", async () => {
    const h = await rig("quiet");
    const before = "2026-01-01T00:00:00.000Z";
    getDatabase().run("UPDATE topics SET updated_at = ? WHERE id = ?", [before, h.a.id]);

    const res = await h.patch(h.a.id, { model: "opus", activity: false });
    expect(res.status).toBe(200);
    expect(h.ctx.getTopicById(h.a.id)?.model).toBe("opus");
    expect(h.ctx.getTopicById(h.a.id)?.updatedAt).toBe(before);
    expect(h.broadcasts.find((m) => m.type === "topic:updated")?.topic?.updatedAt).toBe(before);

    // Any other PATCH still counts as activity.
    await h.patch(h.a.id, { model: "sonnet" });
    expect(h.ctx.getTopicById(h.a.id)?.updatedAt).not.toBe(before);
  });

  test("an unknown id is still a 404", async () => {
    const h = await rig("missing");
    expect((await h.patch("rename-nope", { name: "x" })).status).toBe(404);
  });

  test("refuses to nest a topic under its own grandchild", async () => {
    const h = await rig("cycle");
    const res = await h.patch(h.a.id, { parentId: h.c.id });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toContain("circular");
    expect(h.ctx.getTopicById(h.a.id)?.parentId).toBeNull();
  });

  test("refuses itself as parent, and accepts a legal move", async () => {
    const h = await rig("move");
    expect((await h.patch(h.a.id, { parentId: h.a.id })).status).toBe(400);
    const res = await h.patch(h.c.id, { parentId: h.a.id });
    expect(res.status).toBe(200);
    expect(h.ctx.getTopicById(h.c.id)?.parentId).toBe(h.a.id);
  });

  test("the ancestor walk stops on a cycle already in the data", async () => {
    const h = await rig("loop");
    // b <-> a, written straight into the table; then move c under b.
    getDatabase().run("UPDATE topics SET parent_id = ? WHERE id = ?", [h.b.id, h.a.id]);
    expect(parentIdOf(getDatabase(), h.a.id)).toBe(h.b.id);
    const res = await h.patch(h.c.id, { parentId: h.b.id });
    expect(res.status).toBe(200);
  });

  test("parentIdOf: null for a root and for a missing row", async () => {
    const h = await rig("parent-of");
    expect(parentIdOf(getDatabase(), h.a.id)).toBeNull();
    expect(parentIdOf(getDatabase(), "parent-of-nope")).toBeNull();
    expect(parentIdOf(getDatabase(), h.c.id)).toBe(h.b.id);
  });
});
