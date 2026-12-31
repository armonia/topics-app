/**
 * @covers LAND-25
 * The verdict of the automatic review is written over the board's comment route. Who it is signed by decides
 * whether the delegated sight-ok can ever count: a session token makes it `agent:<session topic>`, a bare
 * daemon token makes it `agent:unidentified`, which the gate refuses.
 */
import { describe, expect, test } from "bun:test";
import { createTasksRouter } from "./tasks";
import { createTaskService } from "../services/tasks";
import { freshDb, makeCtx, call, setCiPhaseMode } from "./tasks-test-support";
import { mintSessionToken, sessionHeaders } from "../../scripts/lib/bridge/session-token";
import { topicsHome } from "../../scripts/lib/state/daemon-state";
import type { IntegrationMeasure } from "../services/integration-queue";

const person = { "X-Topics-Action-Origin": "interface" };
const VERDICT = "Revisione automatica: da unire.\nVerdetto: unire. Ho guardato lo screenshot."; // allow-italian: the reviewer's words

const setup = async () => {
  const db = setCiPhaseMode(freshDb(), "before");
  const svc = createTaskService(db);
  const router = createTasksRouter(makeCtx(db, []), undefined, {
    integrationCollectMs: 0,
    integrationFilesBetween: async () => [],
    integrationMeasure: async (_p: string, ids: string[]): Promise<IntegrationMeasure> => ({ measured: ids, conflicts: [], verdict: "pass", commit: "f00dcafe" }),
    deliveryFiles: async () => ["client/src/x.tsx"],
    taskDeliveryRef: async () => ({ branch: "topics/x", commit: "abc123456789" }),
  } as Parameters<typeof createTasksRouter>[2]);
  const t = await (await call(router, "POST", "/api/boards/pX/tasks", { text: "card" }))!.json();
  svc.updateBoardSettings(t.projectId, { dispatchAutoMerge: true, reviewChecks: [{ name: "unit-ci", cmd: "github-ci:unit" }] });
  db.run("INSERT INTO topics (id, session_key) VALUES ('author-topic', 'author-key'), ('review-topic', 'review-key')");
  db.prepare("UPDATE tasks SET status = 'review', assigned_topic_id = 'author-topic', delivery_branch = 'topics/x', delivery_commit = 'abc123456789', checks_state = 'pass', checks_commit = 'abc123456789', review_at = '2020-01-01T00:00:00.000Z', preview_image = '/tmp/proof.png' WHERE id = ?").run(t.id);
  await call(router, "PATCH", `/api/boards/${t.projectId}/settings`, { delegateSightOk: true }, person);
  const verdictFrom = async (headers: Record<string, string>) => {
    await call(router, "POST", `/api/boards/${t.projectId}/tasks/${t.id}/comments`, { content: VERDICT }, headers);
    return (db.prepare("SELECT author FROM task_comments WHERE task_id = ? AND content LIKE 'Revisione automatica%'").get(t.id) as { author: string } | null)?.author;
  };
  const land = () => call(router, "POST", `/api/boards/pX/tasks/${t.id}/land`, {});
  const asSession = (key: string) => sessionHeaders(mintSessionToken(topicsHome(), key), key);
  return { verdictFrom, land, asSession };
};

describe("the automatic review signs with its session", () => {
  test("a session token signs the verdict as that session and the card lands", async () => {
    const { verdictFrom, land, asSession } = await setup();
    expect(await verdictFrom(asSession("review-key"))).toBe("agent:review-topic");
    expect((await land())?.status).not.toBe(409);
  });

  test("a bare daemon token signs as unidentified and the card is held", async () => {
    const { verdictFrom, land } = await setup();
    expect(await verdictFrom({ "X-Daemon-Token": "shared" })).toBe("agent:unidentified");
    expect((await land())?.status).toBe(409);
  });

  test("the review session is the delivery author: held", async () => {
    const { verdictFrom, land, asSession } = await setup();
    expect(await verdictFrom(asSession("author-key"))).toBe("agent:author-topic");
    expect((await land())?.status).toBe(409);
  });
});
