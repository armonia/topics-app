/**
 * Moving a chat toward less control (`autonomyLevel` to a looser level) is the
 * person's: an agent that can PATCH its own topic would otherwise free itself
 * (card 3d385474). Tightening stays open.
 *
 * @covers PERSON-SIG-09
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { cleanupTestDataDir, createTestAppContext, setupTestDataDir, testTmpDir } from "../../tests/integration/helpers";
import { clearTestKey, enrollTestKey, INTERFACE_MARK, personRequest } from "../lib/person-signature-test-support";
import { createTopicsRouter } from "./topics";
import type { Topic } from "../types";

const ROOT = testTmpDir("topics-update-autonomy");
beforeAll(() => setupTestDataDir(`${ROOT}/data`));
afterAll(() => cleanupTestDataDir(ROOT));

let key: import("node:crypto").KeyObject;
beforeEach(async () => { key = (await enrollTestKey()).privateKey; });
afterEach(() => { clearTestKey(); });

async function rig(level: Topic["autonomyLevel"]) {
  const ctx = await createTestAppContext();
  const now = new Date().toISOString();
  const topic = {
    id: `auto-${level}`, name: "t", slug: "t", parentId: null, links: [], sessionKey: `topic:auto-${level}`,
    color: "#5865f2", icon: "MessageSquare", createdAt: now, updatedAt: now, archived: false, autonomyLevel: level,
  } as Topic;
  ctx.saveSingleTopic(topic);
  const router = createTopicsRouter(ctx);
  const patch = async (body: Record<string, unknown>, signed = false) => {
    const target = `/api/topics/${topic.id}`;
    const req = await personRequest("PATCH", target, { body, headers: INTERFACE_MARK, ...(signed ? { key } : {}) });
    return (await router(req, new URL(req.url), target, "PATCH")) as Response;
  };
  return { ctx, topic, patch };
}

describe("PATCH /api/topics/:id autonomyLevel", () => {
  test("loosening unsigned is 403 and keeps the level, signed passes", async () => {
    const h = await rig("ask");
    expect((await h.patch({ autonomyLevel: "yolo" })).status).toBe(403);
    expect(h.ctx.getTopicById(h.topic.id)?.autonomyLevel).toBe("ask");
    expect((await h.patch({ autonomyLevel: "yolo" }, true)).status).toBe(200);
    expect(h.ctx.getTopicById(h.topic.id)?.autonomyLevel).toBe("yolo");
  });

  // A single step looser is already a loosening: a `> rank + 1` slip would let an agent climb one rung at a time.
  test.each([["ask", "auto-apply"], ["auto-apply", "yolo"]] as const)("one step looser (%s to %s) unsigned is 403", async (from, to) => {
    const h = await rig(from);
    expect((await h.patch({ autonomyLevel: to })).status).toBe(403);
    expect(h.ctx.getTopicById(h.topic.id)?.autonomyLevel).toBe(from);
    expect((await h.patch({ autonomyLevel: to }, true)).status).toBe(200);
    expect(h.ctx.getTopicById(h.topic.id)?.autonomyLevel).toBe(to);
  });

  test("echoing the current level back does not pin a topic that follows the default", async () => {
    const h = await rig("auto-apply");
    expect((await h.patch({ autonomyLevel: "auto-apply", permissionPolicy: null })).status).toBe(200);
    expect(h.ctx.getTopicById(h.topic.id)?.permissionPolicy ?? null).toBeNull();
    expect((await h.patch({ autonomyLevel: "auto-apply" })).status).toBe(200);
    expect(h.ctx.getTopicById(h.topic.id)?.permissionPolicy ?? null).toBeNull();
  });

  test("tightening passes without a signature", async () => {
    const h = await rig("yolo");
    expect((await h.patch({ autonomyLevel: "ask" })).status).toBe(200);
    expect(h.ctx.getTopicById(h.topic.id)?.autonomyLevel).toBe("ask");
  });
});
