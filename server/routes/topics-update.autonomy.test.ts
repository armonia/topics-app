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
import { effectivePolicyForTopic, legacyAutonomyForPolicy, policyLooseness, type PermissionPolicy } from "../lib/permission-policy";

const ROOT = testTmpDir("topics-update-autonomy");
beforeAll(() => setupTestDataDir(`${ROOT}/data`));
afterAll(() => cleanupTestDataDir(ROOT));

let key: import("node:crypto").KeyObject;
beforeEach(async () => { key = (await enrollTestKey()).privateKey; });
afterEach(() => { clearTestKey(); });

let sharedCtx: Awaited<ReturnType<typeof createTestAppContext>> | undefined;
let rigCount = 0;

/** `policy` omitted = the topic pins its own policy equal to the level; `null` = it follows the default. */
async function rig(level: Topic["autonomyLevel"], policy?: PermissionPolicy | null) {
  const ctx = (sharedCtx ??= await createTestAppContext());
  const now = new Date().toISOString();
  const id = `auto-${level}-${rigCount++}`;
  const topic = {
    id, name: "t", slug: "t", parentId: null, links: [], sessionKey: `topic:${id}`,
    color: "#5865f2", icon: "MessageSquare", createdAt: now, updatedAt: now, archived: false, autonomyLevel: level,
    permissionPolicy: policy === undefined ? level : policy,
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
    const h = await rig("auto-apply", null);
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

const ALL_POLICY_LEVELS: readonly PermissionPolicy[] = ["ask", "review", "auto-apply", "yolo"];
const BEFORE: readonly (PermissionPolicy | null)[] = [null, ...ALL_POLICY_LEVELS];

function setDefault(policy: PermissionPolicy) {
  const db = sharedCtx!.db as unknown as { prepare: (q: string) => { run: (...a: unknown[]) => unknown } };
  db.prepare("UPDATE app_settings SET default_permission_policy = ? WHERE id = 1").run(policy);
}
const effective = (topicId: string) => {
  const t = sharedCtx!.getTopicById(topicId)!;
  return effectivePolicyForTopic(sharedCtx!.db as never, { permission_policy: t.permissionPolicy ?? null, project_path: t.projectPath ?? null });
};

// The signature rule is about the policy IN FORCE, before and after: a null follows the default.
describe("PATCH /api/topics/:id widening is judged on the effective policy", () => {
  for (const def of ALL_POLICY_LEVELS) {
    test(`permissionPolicy table under the default ${def}`, async () => {
      await rig("ask");
      setDefault(def);
      for (const before of BEFORE) {
        for (const after of BEFORE) {
          const h = await rig("auto-apply", before);
          const was = effective(h.topic.id);
          const will = after ?? def;
          const looser = policyLooseness(will) > policyLooseness(was);
          const unsigned = await h.patch({ permissionPolicy: after });
          const label = `default ${def}, ${before} -> ${after}`;
          if (looser) {
            expect([label, unsigned.status]).toEqual([label, 403]);
            expect([label, effective(h.topic.id)]).toEqual([label, was]);
            expect([label, (await h.patch({ permissionPolicy: after }, true)).status]).toEqual([label, 200]);
          } else {
            expect([label, unsigned.status]).toEqual([label, 200]);
          }
          expect([label, effective(h.topic.id)]).toEqual([label, will]);
        }
      }
    });

    test(`autonomyLevel table under the default ${def}`, async () => {
      await rig("ask");
      setDefault(def);
      for (const before of BEFORE) {
        for (const level of ["ask", "auto-apply", "yolo"] as const) {
          // A stale legacy level on the row must not matter: the policy in force decides.
          const h = await rig("yolo", before);
          const was = effective(h.topic.id);
          const will: PermissionPolicy = level === legacyAutonomyForPolicy(was) ? was : level;
          const looser = policyLooseness(will) > policyLooseness(was);
          const unsigned = await h.patch({ autonomyLevel: level });
          const label = `default ${def}, ${before} -> level ${level}`;
          expect([label, unsigned.status]).toEqual([label, looser ? 403 : 200]);
          if (looser) expect([label, (await h.patch({ autonomyLevel: level }, true)).status]).toEqual([label, 200]);
          expect([label, effective(h.topic.id)]).toEqual([label, will]);
        }
      }
    });
  }

  test("approving a plan under the «ask» default leaves the plan (signed)", async () => {
    await rig("ask");
    setDefault("ask");
    const h = await rig("auto-apply", null);
    expect(effective(h.topic.id)).toBe("ask");
    expect((await h.patch({ autonomyLevel: "auto-apply" }, true)).status).toBe(200);
    expect(effective(h.topic.id)).toBe("auto-apply");
  });
});
