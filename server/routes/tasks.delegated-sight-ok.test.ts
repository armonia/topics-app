/**
 * @covers LAND-05
 * Card 1e5ff0d2: a board may let an independent reviewer give the sight-ok of a UI card. Off by
 * default; only a person switches it. With it on, a card lands on a green CI, a reviewer's "unire"
 * that is not the delivery's author, and visual proof; every such close leaves a trace a person rereads.
 */
import { describe, expect, test } from "bun:test";
import { createTasksRouter } from "./tasks";
import { createTaskService } from "../services/tasks";
import { delegatedSightOkOf, deliveryAuthors } from "../services/visual-ok-gate";
import { DELEGATED_SIGHT_OK_NOTE } from "../services/sight-ok-delegation";
import { freshDb, makeCtx, call, setCiPhaseMode } from "./tasks-test-support";
import type { IntegrationMeasure } from "../services/integration-queue";

const PERSON = { "X-Topics-Action-Origin": "interface" };
const AUTHOR = "author-topic";
const REVIEWER = "reviewer-topic";
const VERDICT = "Revisione automatica: da unire. Prova: `gh pr checks` tutto pass.";

const setup = async (opts: { delegated?: boolean; proof?: boolean; ci?: "pass" | "fail" } = {}) => {
  const db = setCiPhaseMode(freshDb(), "before");
  const svc = createTaskService(db);
  const router = createTasksRouter(makeCtx(db, []), undefined, {
    integrationCollectMs: 0,
    integrationFilesBetween: async () => [],
    integrationMeasure: async (_p: string, ids: string[]): Promise<IntegrationMeasure> => ({ measured: ids, conflicts: [], verdict: "pass", commit: "f00dcafe" }),
    deliveryFiles: async () => ["client/src/x.tsx"],
    taskDeliveryRef: async () => ({ branch: "topics/x", commit: "abc123456789" }),
  } as Parameters<typeof createTasksRouter>[2]);
  const t = await (await call(router, "POST", "/api/boards/pX/tasks", { text: "UI card" }))!.json();
  svc.updateBoardSettings(t.projectId, { dispatchAutoMerge: true, reviewChecks: [{ name: "unit-ci", cmd: "github-ci:unit" }] });
  db.run(`INSERT INTO topics (id) VALUES ('${AUTHOR}'), ('${REVIEWER}')`);
  db.prepare(
    `UPDATE tasks SET status = 'review', delivery_branch = 'topics/x', delivery_commit = 'abc123456789', review_at = '2026-12-06T03:00:00.000Z',
       checks_state = ?, checks_commit = 'abc123456789', assigned_topic_id = ?, preview_image = ? WHERE id = ?`,
  ).run(opts.ci ?? "pass", AUTHOR, opts.proof === false ? null : "/tmp/proof/preview.png", t.id);
  if (opts.delegated) {
    const on = await call(router, "PUT", `/api/boards/${t.projectId}/workflow`, { delegatedSightOk: true }, PERSON);
    expect(on?.status).toBe(200);
  }
  return { db, svc, router, t };
};

const approve = (router: Awaited<ReturnType<typeof setup>>["router"], id: string) =>
  call(router, "POST", `/api/boards/pX/tasks/${id}/review`, { decision: "approve" }, { "x-agent-token": "reviewer" });

describe("the switch", () => {
  test("off by default: the reviewer's verdict does not land the card", async () => {
    const { svc, router, t } = await setup();
    svc.addComment({ taskId: t.id, author: `agent:${REVIEWER}`, content: VERDICT });
    const r = await approve(router, t.id);
    expect(r?.status).toBe(409);
    expect((await r!.json()).code).toBe("visual_ok_missing");
    expect(svc.get(t.id)!.task.status).toBe("review");
  });
  test("an agent switching it on gets 403 and the switch stays off", async () => {
    const { router, t } = await setup();
    for (const headers of [{ ...PERSON, "x-agent-token": "a" }, { ...PERSON, Authorization: "Bearer x" }, undefined]) {
      const r = await call(router, "PUT", `/api/boards/${t.projectId}/workflow`, { delegatedSightOk: true }, headers);
      expect(r?.status).toBe(403);
      expect((await r!.json()).code).toBe("person_only");
    }
    const view = await (await call(router, "GET", `/api/boards/${t.projectId}/workflow`, undefined, PERSON))!.json();
    expect(view.rules.delegatedSightOk).toBe(false);
  });
  test("a person switches it on and off from the interface", async () => {
    const { router, t } = await setup({ delegated: true });
    const on = await (await call(router, "GET", `/api/boards/${t.projectId}/workflow`, undefined, PERSON))!.json();
    expect(on.rules.delegatedSightOk).toBe(true);
    const off = await call(router, "PUT", `/api/boards/${t.projectId}/workflow`, { delegatedSightOk: false }, PERSON);
    expect((await off!.json()).rules.delegatedSightOk).toBe(false);
  });
});

describe("switch on", () => {
  test("reviewer other than the author, verdict unire, green CI and proof: the card lands and leaves its trace", async () => {
    const { svc, router, t } = await setup({ delegated: true });
    svc.addComment({ taskId: t.id, author: `agent:${REVIEWER}`, content: VERDICT });
    const r = await approve(router, t.id);
    expect(r?.status).not.toBe(409);
    const after = svc.get(t.id)!;
    expect(after.task.status !== "review" || !!after.task.landIntent).toBe(true);
    const note = after.comments.find((c) => c.content.startsWith(DELEGATED_SIGHT_OK_NOTE));
    expect(note?.kind).toBe("review-note");
    expect(note?.content).toContain(`agent:${REVIEWER}`);
    expect(note?.content).toContain("da unire");
    expect(note?.content).toContain("preview.png");
    const list = await (await call(router, "GET", `/api/boards/${t.projectId}/delegated-sight-oks`, undefined, PERSON))!.json();
    expect(list.entries.map((e: { taskId: string }) => e.taskId)).toEqual([t.id]);
  });
  test("the reviewer is the author of the delivery: it does not land", async () => {
    const { svc, router, t } = await setup({ delegated: true });
    svc.addComment({ taskId: t.id, author: `agent:${AUTHOR}`, content: VERDICT });
    await heldFor(await approve(router, t.id), "the reviewer is the author of the delivery");
    expect(svc.get(t.id)!.task.status).toBe("review");
  });
  test("a reviewer with a shared credential (agent:unidentified) proves no identity: it does not land", async () => {
    const { svc, router, t } = await setup({ delegated: true });
    svc.addComment({ taskId: t.id, author: "agent:unidentified", content: VERDICT });
    await heldFor(await approve(router, t.id), "the reviewer is not identified");
  });
  test("no proof, or the reviewer asking for a human eye: it does not land", async () => {
    {
      const { svc, router, t } = await setup({ delegated: true, proof: false });
      svc.addComment({ taskId: t.id, author: `agent:${REVIEWER}`, content: VERDICT });
      await heldFor(await approve(router, t.id), "no visual proof attached");
    }
    const { svc, router, t } = await setup({ delegated: true });
    svc.addComment({ taskId: t.id, author: `agent:${REVIEWER}`, content: `${VERDICT} Però qui serve occhio umano sul colore.` });
    await heldFor(await approve(router, t.id), "the reviewer asked for a human eye");
  });
  test("a CI that is not green on the delivered commit: the gate holds", async () => {
    const { db, svc, router, t } = await setup({ delegated: true });
    db.prepare("UPDATE tasks SET checks_commit = 'ffff0000' WHERE id = ?").run(t.id);
    svc.addComment({ taskId: t.id, author: `agent:${REVIEWER}`, content: VERDICT });
    await heldFor(await approve(router, t.id), "the CI is not green on the delivered commit");
  });
});

const heldFor = async (r: Response | null | undefined, reason: string) => {
  expect(r?.status).toBe(409);
  const body = await r!.json();
  expect(body.code).toBe("visual_ok_missing");
  expect(body.error).toContain(reason);
};

describe("pure: who wrote the delivery", () => {
  const card = { assignedTopicId: "a", deliveryCommit: "abc1", checksState: "pass", checksCommit: "abc1", previewImage: "/p.png" };
  const at = "2026-12-06T04:00:00.000Z";
  test("the session that moved the card to review or signed the delivery statement is an author too", () => {
    const thread = [
      { author: "agent:b", kind: "status", content: "in_progress→review", createdAt: at },
      { author: "agent:c", kind: "delivery", content: "Cosa e perché", createdAt: at },
    ];
    expect([...deliveryAuthors(card, thread)].sort()).toEqual(["agent:a", "agent:b", "agent:c"]);
    for (const who of ["agent:b", "agent:c"]) {
      const d = delegatedSightOkOf({ brief: "x", card, reviewAt: "2026-12-06T03:00:00.000Z", thread: [...thread, { author: who, kind: "comment", content: VERDICT, createdAt: at }] });
      expect(d).toEqual({ hold: "the reviewer is the author of the delivery" });
    }
  });
  test("a later reject, a brief asking a product choice, or a verdict before the delivery: held", () => {
    const v = (content: string, createdAt = at) => ({ author: "agent:r", kind: "comment", content, createdAt });
    const reviewAt = "2026-12-06T03:00:00.000Z";
    expect("hold" in delegatedSightOkOf({ brief: "x", card, reviewAt, thread: [v(VERDICT), v("Revisione automatica: da rifare. manca il test", "2026-12-06T05:00:00.000Z")] })).toBe(true);
    expect("hold" in delegatedSightOkOf({ brief: "la scelta di prodotto la fa Attilio", card, reviewAt, thread: [v(VERDICT)] })).toBe(true);
    expect("hold" in delegatedSightOkOf({ brief: "x", card, reviewAt, thread: [v(VERDICT, "2026-12-06T02:00:00.000Z")] })).toBe(true);
    // A review telling a held land is not a verdict: the earlier merge verdict still stands. allow-italian: the next line quotes the reviewer
    expect("ok" in delegatedSightOkOf({ brief: "x", card, reviewAt, thread: [v(VERDICT), v("Revisione automatica: serve Attilio. la revisione dice di unire", "2026-12-06T05:00:00.000Z")] })).toBe(true);
  });
});

describe("the migration on a database of before", () => {
  test("adds the column, an old row reads as off, the switch round-trips", async () => {
    const { Database } = await import("bun:sqlite");
    const { readFileSync, readdirSync } = await import("node:fs");
    const { join } = await import("node:path");
    const { readWorkflowRules, writeWorkflowRules } = await import("../services/board-workflow");
    const db = new Database(":memory:");
    db.run("CREATE TABLE board_workflow_rules (scope TEXT PRIMARY KEY, ci_phase INTEGER, person_paths TEXT, scheduled_review_minutes INTEGER, reviewer_models TEXT, reviewer_covers TEXT, updated_at TEXT NOT NULL)");
    db.run("INSERT INTO board_workflow_rules (scope, ci_phase, updated_at) VALUES ('p1', 1, 'x')");
    expect(readWorkflowRules(db, "p1").delegatedSightOk).toBe(false);
    const dir = join(import.meta.dir, "..", "db", "migrations");
    const file = readdirSync(dir).find((f) => f.endsWith("-delegated-sight-ok.sql"))!;
    db.run(readFileSync(join(dir, file), "utf-8"));
    expect(readWorkflowRules(db, "p1")).toMatchObject({ ciPhase: "before", delegatedSightOk: false });
    writeWorkflowRules(db, "*", { delegatedSightOk: true }, "y");
    expect(readWorkflowRules(db, "p2").delegatedSightOk).toBe(true);
    writeWorkflowRules(db, "p1", { delegatedSightOk: false }, "y");
    expect(readWorkflowRules(db, "p1").delegatedSightOk).toBe(false);
    expect(readWorkflowRules(db, "p1").ciPhase).toBe("before");
  });
});
