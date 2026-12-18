/**
 * @covers LAND-05
 * AN APPROVE NEVER CLOSES A CARD OVER A DELIVERY THAT IS NOT THERE (card 09047c0e, 18/12).
 *
 * The card named `topics/fugitive-cricket` as its delivery branch, which origin
 * did not have, with an empty `delivery_commit`; the work lived on another
 * branch. `POST …/review` approve closed it `done` and the land had nothing to
 * carry. Now the approve answers 409 «consegna mancante: <motivo>» and the card
 * stays in review; a real delivery still enters the land as before.
 *
 * Review (18/12): a reply-only card also has a branch and a null commit, but
 * one git MEASURED as holding no code of its own (zero files). That one is not
 * a missing delivery and still closes `done`.
 */
import { describe, expect, test } from "bun:test";
import { createTasksRouter } from "./tasks";
import { createTaskService } from "../services/tasks";
import { freshDb, makeCtx, call, setCiPhaseMode } from "./tasks-test-support";
import type { IntegrationMeasure } from "../services/integration-queue";
import type { DeliveryFacts, DeliveryProbe } from "../services/approve-delivery-guard";
import { deliveryMissingReason } from "../services/approve-delivery-guard";

const ON_ORIGIN: DeliveryFacts = { branchOnOrigin: true, commitInBranch: true, commitInMain: false };

type Captured = { branch: string; commit: string | null; filesChanged?: number; insertions?: number; deletions?: number };

async function setup(opts: { probe: DeliveryProbe; branch: string; commit: string | null; captured?: Captured | null }) {
  const db = setCiPhaseMode(freshDb(), "before");
  const svc = createTaskService(db);
  let measured = 0;
  const router = createTasksRouter(makeCtx(db, []), undefined, {
    integrationCollectMs: 0,
    integrationFilesBetween: async () => [],
    integrationMeasure: async (_p: string, ids: string[]): Promise<IntegrationMeasure> => {
      measured += 1;
      return { measured: ids, conflicts: [], verdict: "pass", commit: "f00dcafe" };
    },
    taskDeliveryRef: async () => opts.captured === undefined ? { branch: opts.branch, commit: opts.commit } : opts.captured,
    deliveryProbe: opts.probe,
  } as Parameters<typeof createTasksRouter>[2]);
  const t = await (await call(router, "POST", "/api/boards/pX/tasks", { text: "cura" }))!.json();
  svc.updateBoardSettings(t.projectId, {
    dispatchAutoMerge: true,
    reviewChecks: [{ name: "unit-ci", cmd: "github-ci:unit" }],
  });
  db.prepare("UPDATE tasks SET status = 'review', delivery_branch = ?, delivery_commit = ? WHERE id = ?")
    .run(opts.branch, opts.commit, t.id);
  const statusOf = () => (db.query("SELECT status FROM tasks WHERE id = ?").get(t.id) as { status: string }).status;
  return { router, db, svc, t, statusOf, measured: () => measured };
}

describe("approve con la consegna mancante", () => {
  test("(a) delivery_commit vuoto e nessuna misura che il ramo sia vuoto: 409 «consegna mancante», resta in review", async () => {
    let probed = 0;
    const { router, t, statusOf, measured } = await setup({
      branch: "topics/fugitive-cricket", commit: null,
      // The capture "succeeds" with no commit, but git measured nothing: nothing proves the branch is empty.
      captured: { branch: "topics/fugitive-cricket", commit: null },
      probe: async () => { probed += 1; return ON_ORIGIN; },
    });

    const r = await call(router, "POST", `/api/boards/pX/tasks/${t.id}/review`, { decision: "approve" });
    expect(r?.status).toBe(409);
    const body = await r!.json();
    expect(body.code).toBe("delivery_missing");
    expect(body.error).toStartWith("consegna mancante:");
    expect(body.error).toContain("delivery_commit vuoto");
    await Bun.sleep(30);
    expect(statusOf()).toBe("review");
    expect(measured()).toBe(0);
    expect(probed).toBe(0);
  });

  test("(a) neanche `force` (override dei check rossi) la chiude done", async () => {
    const { router, t, statusOf } = await setup({
      branch: "topics/fugitive-cricket", commit: null,
      captured: { branch: "topics/fugitive-cricket", commit: null },
      probe: async () => ON_ORIGIN,
    });
    const r = await call(router, "POST", `/api/boards/pX/tasks/${t.id}/review`, { decision: "approve", force: true });
    expect(r?.status).toBe(409);
    expect((await r!.json()).code).toBe("delivery_missing");
    expect(statusOf()).toBe("review");
  });

  test("(a) delivery_commit vuoto con file non committati nel worktree: 409", async () => {
    const { router, db, t, statusOf } = await setup({
      branch: "topics/fugitive-cricket", commit: null,
      captured: { branch: "topics/fugitive-cricket", commit: null, filesChanged: 0, insertions: 0, deletions: 0 },
      probe: async () => ON_ORIGIN,
    });
    db.prepare("UPDATE tasks SET delivery_uncommitted_files = 3 WHERE id = ?").run(t.id);
    const r = await call(router, "POST", `/api/boards/pX/tasks/${t.id}/review`, { decision: "approve" });
    expect(r?.status).toBe(409);
    expect((await r!.json()).error).toContain("file non committati");
    expect(statusOf()).toBe("review");
  });

  test("card di sola risposta: commit nullo VERIFICATO (zero file propri misurati) chiude done come prima", async () => {
    let probed = 0;
    const { router, t, statusOf, measured } = await setup({
      branch: "topics/quiet-answer", commit: null,
      captured: { branch: "topics/quiet-answer", commit: null, filesChanged: 0, insertions: 0, deletions: 0 },
      // Its branch is never pushed (nothing beyond main): origin does not have it, and that must not refuse it.
      probe: async () => { probed += 1; return { branchOnOrigin: false, commitInBranch: null, commitInMain: null }; },
    });
    const r = await call(router, "POST", `/api/boards/pX/tasks/${t.id}/review`, { decision: "approve" });
    expect(r?.status).toBe(200);
    await Bun.sleep(30);
    expect(statusOf()).toBe("done");
    expect(measured()).toBe(0);
    expect(probed).toBe(0);
  });

  test("(b) ramo di consegna assente su origin: 409, resta in review", async () => {
    const { router, t, statusOf, measured } = await setup({
      branch: "topics/fugitive-cricket", commit: "abc1234567890",
      probe: async () => ({ branchOnOrigin: false, commitInBranch: null, commitInMain: false }),
    });
    const r = await call(router, "POST", `/api/boards/pX/tasks/${t.id}/review`, { decision: "approve" });
    expect(r?.status).toBe(409);
    const body = await r!.json();
    expect(body.code).toBe("delivery_missing");
    expect(body.error).toBe("consegna mancante: il ramo di consegna `topics/fugitive-cricket` non esiste su origin");
    await Bun.sleep(30);
    expect(statusOf()).toBe("review");
    expect(measured()).toBe(0);
  });

  test("(c) consegna vera: il land parte come oggi (fase CI, 202)", async () => {
    const seen: Array<[string, string]> = [];
    const { router, svc, t, measured } = await setup({
      branch: "topics/rippling-outpost", commit: "f00dcafe1234",
      probe: async (_p, branch, commit) => { seen.push([branch, commit]); return ON_ORIGIN; },
    });
    const r = await call(router, "POST", `/api/boards/pX/tasks/${t.id}/review`, { decision: "approve" });
    expect(r?.status).toBe(202);
    const body = await r!.json();
    expect(body.status).toBe("review");
    expect(body.stage).toBe("ci");
    expect(seen).toEqual([["topics/rippling-outpost", "f00dcafe1234"]]);
    await Bun.sleep(50);
    expect(measured()).toBe(1);
    expect(svc.get(t.id)!.task.status).not.toBe("done");
  });

  test("`superseded` resta il gesto esplicito che chiude senza consegna", async () => {
    const { router, t, statusOf } = await setup({
      branch: "topics/fugitive-cricket", commit: null,
      captured: { branch: "topics/fugitive-cricket", commit: null },
      probe: async () => ({ branchOnOrigin: false, commitInBranch: null, commitInMain: null }),
    });
    const r = await call(router, "POST", `/api/boards/pX/tasks/${t.id}/review`, { decision: "approve", superseded: true });
    expect(r?.status).toBe(200);
    expect(statusOf()).toBe("done");
  });
});

describe("deliveryMissingReason", () => {
  const task = { projectId: "pX", deliveryBranch: "topics/x", deliveryCommit: "abc1234567" };
  test("un commit già contenuto in main basta, anche senza ramo su origin", async () => {
    expect(await deliveryMissingReason(task, async () => ({ branchOnOrigin: false, commitInBranch: null, commitInMain: true }))).toBeNull();
  });
  test("un commit che non sta né nel ramo né in main è rifiutato", async () => {
    const why = await deliveryMissingReason(task, async () => ({ branchOnOrigin: true, commitInBranch: false, commitInMain: false }));
    expect(why).toBe("consegna mancante: il commit consegnato abc1234567 non è contenuto né nel ramo `topics/x` né in main");
  });
  test("una risposta sconosciuta (niente checkout, git muto) non blocca", async () => {
    expect(await deliveryMissingReason(task, async () => ({ branchOnOrigin: null, commitInBranch: null, commitInMain: null }))).toBeNull();
    expect(await deliveryMissingReason(task, async () => { throw new Error("git down"); })).toBeNull();
  });
  test("commit vuoto: passa solo se misurato a zero file e senza file non committati", async () => {
    const empty = { projectId: "pX", deliveryBranch: "topics/x", deliveryCommit: null };
    expect(await deliveryMissingReason({ ...empty, deliveryFilesChanged: 0 }, async () => ON_ORIGIN)).toBeNull();
    expect(await deliveryMissingReason({ ...empty, deliveryFilesChanged: null }, async () => ON_ORIGIN)).toStartWith("consegna mancante:");
    expect(await deliveryMissingReason({ ...empty, deliveryFilesChanged: 4 }, async () => ON_ORIGIN)).toStartWith("consegna mancante:");
    expect(await deliveryMissingReason({ ...empty, deliveryFilesChanged: 0, deliveryUncommittedFiles: 2 }, async () => ON_ORIGIN)).toContain("2 file non committati");
  });
    test("nessun ramo di consegna: la guardia non si applica", async () => {
    expect(await deliveryMissingReason({ projectId: "pX", deliveryBranch: null, deliveryCommit: null }, async () => ON_ORIGIN)).toBeNull();
  });
});
