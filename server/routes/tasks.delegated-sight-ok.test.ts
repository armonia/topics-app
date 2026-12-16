/**
 * @covers LAND-25
 * A board may let an independent reviewer give the sight-ok: the switch is meant for a person (a local curl with the interface mark can still flip it, the known limit of the comments, closed by card-is-a-chat F2), the reviewer is never the
 * delivery author, and every delegated close leaves a trace a person can list.
 */
import { describe, expect, test } from "bun:test";
import { createTasksRouter } from "./tasks";
import { createTaskService } from "../services/tasks";
import { freshDb, makeCtx, call, setCiPhaseMode } from "./tasks-test-support";
import type { IntegrationMeasure } from "../services/integration-queue";

const person = { "X-Topics-Action-Origin": "interface" };
const VERDICT = "Verdetto: unire. Ho guardato lo screenshot."; // allow-italian: the reviewer's verdict word

const setup = async (brief = "card") => {
  const db = setCiPhaseMode(freshDb(), "before");
  const svc = createTaskService(db);
  const router = createTasksRouter(makeCtx(db, []), undefined, {
    integrationCollectMs: 0,
    integrationFilesBetween: async () => [],
    integrationMeasure: async (_p: string, ids: string[]): Promise<IntegrationMeasure> => ({ measured: ids, conflicts: [], verdict: "pass", commit: "f00dcafe" }),
    deliveryFiles: async () => ["client/src/x.tsx"],
    taskDeliveryRef: async () => ({ branch: "topics/x", commit: "abc123456789" }),
  } as Parameters<typeof createTasksRouter>[2]);
  const t = await (await call(router, "POST", "/api/boards/pX/tasks", { text: brief }))!.json();
  svc.updateBoardSettings(t.projectId, { dispatchAutoMerge: true, reviewChecks: [{ name: "unit-ci", cmd: "github-ci:unit" }] });
  db.run("INSERT INTO topics (id) VALUES ('author-topic')");
  db.prepare("UPDATE tasks SET status = 'review', assigned_topic_id = 'author-topic', delivery_branch = 'topics/x', delivery_commit = 'abc123456789', checks_state = 'pass', checks_commit = 'abc123456789', review_at = '2026-12-06T03:00:00.000Z' WHERE id = ?").run(t.id);
  const review = (author: string, content = VERDICT, media: string[] = ["/tmp/proof.png"]) => {
    const c = svc.addComment({ taskId: t.id, author, content, media });
    db.prepare("UPDATE task_comments SET created_at = '2026-12-06T04:00:00.000Z' WHERE id = ?").run(c.id);
  };
  const land = () => call(router, "POST", `/api/boards/pX/tasks/${t.id}/land`, {});
  const turn = (on: boolean) => call(router, "PATCH", `/api/boards/${t.projectId}/settings`, { delegateSightOk: on }, person);
  const setChecks = (state: string | null, commit = "abc123456789") => db.prepare("UPDATE tasks SET checks_state = ?, checks_commit = ? WHERE id = ?").run(state, commit, t.id);
  const forceLand = () => call(router, "POST", `/api/boards/pX/tasks/${t.id}/land`, { force: true });
  return { db, svc, router, t, review, land, turn, setChecks, forceLand };
};

describe("delegated sight-ok", () => {
  test("switch off: an agent's ok does not land the card", async () => {
    const { review, land } = await setup();
    review("agent:reviewer-1");
    const r = await land();
    expect(r?.status).toBe(409);
    expect((await r!.json()).code).toBe("visual_ok_missing");
  });

  test("switch on, another reviewer, verdict, proof: the card lands and leaves a listed trace", async () => {
    const { t, review, land, turn, router } = await setup();
    const tr = await turn(true); if (tr?.status !== 200) throw new Error(await tr!.text()); expect(tr?.status).toBe(200);
    review("agent:reviewer-1");
    const r = await land();
    expect(r?.status).not.toBe(409);
    const list = await (await call(router, "GET", `/api/boards/${t.projectId}/delegated-sight-oks`))!.json();
    expect(list.items).toHaveLength(1);
    expect(list.items[0].note).toContain("agent:reviewer-1");
    expect(list.items[0].note).toContain("proof.png");
  });

  test("the reviewer is the delivery author: the card does not land", async () => {
    const { review, land, turn } = await setup();
    await turn(true);
    review("agent:author-topic");
    const r = await land();
    expect(r?.status).toBe(409);
  });

  test("an unidentified agent signature is not an independent reviewer", async () => {
    const { review, land, turn } = await setup();
    await turn(true);
    review("agent:unidentified");
    expect((await land())?.status).toBe(409);
  });

  test("no visual proof, no verdict, or a human eye asked: the card stays held", async () => {
    for (const [content, media] of [[VERDICT, []], ["Sembra a posto", ["/tmp/proof.png"]], [`${VERDICT} Serve occhio umano.`, ["/tmp/proof.png"]]] as const) {
      const { review, land, turn } = await setup();
      await turn(true);
      review("agent:reviewer-1", content, [...media]);
      expect((await land())?.status).toBe(409);
    }
  });

  test("a brief that asks for the person's eye on a product choice keeps the card held", async () => {
    const { review, land, turn } = await setup("Scelta di prodotto: serve il tuo occhio");
    await turn(true);
    review("agent:reviewer-1");
    expect((await land())?.status).toBe(409);
  });

  test("an agent turning the switch on gets 403 and nothing changes", async () => {
    const { t, svc, router } = await setup();
    const r = await call(router, "PATCH", `/api/boards/${t.projectId}/settings`, { delegateSightOk: true }, { Authorization: "Bearer gateway-token", ...person });
    expect(r?.status).toBe(403);
    expect(svc.getBoardSettings(t.projectId).delegateSightOk).toBe(false);
    const bare = await call(router, "PATCH", `/api/boards/${t.projectId}/settings`, { delegateSightOk: true });
    expect(bare?.status).toBe(403);
  });

  test("CI red, running or absent never lands, and force does not open the delegated way", async () => {
    for (const state of ["fail", "running", null, "unknown"]) {
      const { review, land, forceLand, turn, setChecks } = await setup();
      await turn(true);
      review("agent:reviewer-1");
      setChecks(state);
      expect((await land())?.status).toBe(409);
      expect((await forceLand())?.status).toBe(409);
    }
  });

  test("a green CI measured on another commit does not count", async () => {
    const { review, forceLand, turn, setChecks } = await setup();
    await turn(true);
    review("agent:reviewer-1");
    setChecks("pass", "deadbeef0000");
    expect((await forceLand())?.status).toBe(409);
  });

  test("a later contrary verdict withdraws the earlier one", async () => {
    const { review, land, turn } = await setup();
    await turn(true);
    review("agent:reviewer-1");
    review("agent:reviewer-1", "Verdetto: rimandare. Manca un caso."); // allow-italian: the reviewer's verdict word
    expect((await land())?.status).toBe(409);
  });

  test("a sentence that only mentions the verdict word is not a verdict", async () => {
    const { review, land, turn } = await setup();
    await turn(true);
    review("agent:reviewer-1", "Non posso ancora dare verdetto: unire"); // allow-italian: the reviewer's words
    expect((await land())?.status).toBe(409);
  });

  test("only an image or a video is a visual proof", async () => {
    const { review, land, turn } = await setup();
    await turn(true);
    review("agent:reviewer-1", VERDICT, ["/tmp/run.log", "/tmp/notes.pdf"]);
    expect((await land())?.status).toBe(409);
  });

  test("the unidentified signature is refused whatever its case", async () => {
    const { review, land, turn } = await setup();
    await turn(true);
    review("agent:Unidentified");
    expect((await land())?.status).toBe(409);
  });
});
