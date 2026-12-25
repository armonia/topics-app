/**
 * @covers LAND-05
 * AN APPROVE NEVER CLOSES A CARD OVER A DELIVERY THAT IS NOT THERE (card 09047c0e, 18/12).
 *
 * The card named `topics/fugitive-cricket` as its delivery branch, which origin
 * did not have, with an empty `delivery_commit`; the work lived on another
 * branch. `POST …/review` approve closed it `done` and the land had nothing to
 * carry. Now the approve answers 409 (missing delivery, with the reason) and the card
 * stays in review; a real delivery still enters the land as before.
 *
 * Review (18/12): a reply-only card also has a branch and a null commit. A
 * null commit alone is not a missing delivery: it is refused only when the card
 * already delivered code main lacks (an earlier branch, `prior_commit`, a PR of
 * its branches even closed). The 09047c0e case is rebuilt on the data the board
 * itself writes: a delivery on `burly-stable`, a person's reject (`land.ts`
 * keeps `prior_branch`/`prior_commit`/`past_delivery_branches`), then an empty
 * delivery on `fugitive-cricket`, checked by the REAL prior-work probe on a
 * throwaway git origin with PR #4203 closed unmerged.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTasksRouter } from "./tasks";
import { createTaskService } from "../services/tasks";
import { freshDb, makeCtx, call, setCiPhaseMode } from "./tasks-test-support";
import type { IntegrationMeasure } from "../services/integration-queue";
import type { DeliveryFacts, DeliveryProbe, PriorWorkProbe } from "../services/approve-delivery-guard";
import { createGitPriorWorkProbe, deliveryMissingReason, earlierBranchesOf } from "../services/approve-delivery-guard";

// A throwaway origin: main, and card 09047c0e's work on `topics/burly-stable`, whose PR #4203 was
// closed unmerged and whose branch is gone (only `refs/pull/4203/head` holds the commit).
const root = mkdtempSync(join(tmpdir(), "approve-delivery-missing-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
function git(cwd: string, ...args: string[]): string {
  const r = Bun.spawnSync(["git", ...args], {
    cwd,
    env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" },
  });
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.toString()}`);
  return r.stdout.toString().trim();
}
const origin = join(root, "origin.git");
const repo = join(root, "repo");
git(root, "init", "--bare", "-b", "main", origin);
git(root, "clone", origin, repo);
git(repo, "checkout", "-b", "main");
writeFileSync(join(repo, "a.txt"), "a");
git(repo, "add", "."); git(repo, "commit", "-m", "base");
git(repo, "push", "origin", "main");
git(repo, "checkout", "-b", "topics/burly-stable");
writeFileSync(join(repo, "burly.txt"), "the real work");
git(repo, "add", "."); git(repo, "commit", "-m", "burly work");
const BURLY = git(repo, "rev-parse", "HEAD");
git(repo, "push", "origin", `${BURLY}:refs/pull/4203/head`);
git(repo, "checkout", "main");
git(repo, "branch", "-D", "topics/burly-stable");
git(repo, "remote", "set-url", "origin", "https://github.com/armonia/sandbox.git");
git(repo, "config", `url.${origin}.insteadOf`, "https://github.com/armonia/sandbox.git");
const realPriorWork: PriorWorkProbe = createGitPriorWorkProbe(() => repo, undefined, async (_cwd, _slug, branch) =>
  branch === "topics/burly-stable" ? [{ number: 4203, state: "closed", merged: false, headSha: BURLY }] : []);
const NO_PRIOR_WORK: PriorWorkProbe = async () => null;

const ON_ORIGIN: DeliveryFacts = { branchOnOrigin: true, commitInBranch: true, commitInMain: false };

type Captured = { branch: string; commit: string | null; filesChanged?: number; insertions?: number; deletions?: number };

async function setup(opts: { probe: DeliveryProbe; branch: string; commit: string | null; captured?: Captured | null; priorWork?: PriorWorkProbe }) {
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
    priorWorkProbe: opts.priorWork ?? NO_PRIOR_WORK,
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

/**
 * Card 09047c0e as the board writes it: delivered on `burly-stable`, rejected by a person (`land.ts`),
 * back in review with an empty delivery on `fugitive-cricket`.
 */
async function rebuild09047c0e(priorWork: PriorWorkProbe = realPriorWork) {
  const s = await setup({
    branch: "topics/burly-stable", commit: BURLY,
    captured: { branch: "topics/fugitive-cricket", commit: null, filesChanged: 0, insertions: 0, deletions: 0 },
    probe: async () => ON_ORIGIN,
    priorWork,
  });
  s.svc.reviewDecision({ taskId: s.t.id, by: "human", decision: "reject", projectId: s.t.projectId });
  s.db.prepare("UPDATE tasks SET status = 'review', delivery_branch = 'topics/fugitive-cricket', delivery_commit = NULL WHERE id = ?").run(s.t.id);
  return s;
}

describe("approve con la consegna mancante", () => {
  test("il rifiuto di land.ts tiene ramo e commit precedenti, come li legge la guardia", async () => {
    const { svc, t } = await rebuild09047c0e();
    const task = svc.get(t.id)!.task;
    expect(task.deliveryBranch).toBe("topics/fugitive-cricket");
    expect(task.deliveryCommit).toBeNull();
    expect(task.priorBranch).toBe("topics/burly-stable");
    expect(task.priorCommit).toBe(BURLY);
    expect(earlierBranchesOf(task)).toEqual(["topics/burly-stable"]);
  });

  test("(a) 09047c0e: delivery_commit vuoto con il lavoro su burly-stable (PR #4203 chiusa): 409 «consegna mancante», resta in review", async () => {
    const { router, t, statusOf, measured } = await rebuild09047c0e();
    const r = await call(router, "POST", `/api/boards/pX/tasks/${t.id}/review`, { decision: "approve" });
    expect(r?.status).toBe(409);
    const body = await r!.json();
    expect(body.code).toBe("delivery_missing");
    expect(body.error).toStartWith("consegna mancante:");
    expect(body.error).toContain("delivery_commit vuoto");
    // The reason says where the work is.
    expect(body.error).toContain("topics/burly-stable");
    await Bun.sleep(30);
    expect(statusOf()).toBe("review");
    expect(measured()).toBe(0);
  });

  test("(a) neanche `force` (override dei check rossi) la chiude done", async () => {
    const { router, t, statusOf } = await rebuild09047c0e();
    const r = await call(router, "POST", `/api/boards/pX/tasks/${t.id}/review`, { decision: "approve", force: true });
    expect(r?.status).toBe(409);
    expect((await r!.json()).code).toBe("delivery_missing");
    expect(statusOf()).toBe("review");
  });

  test("(a) la PR chiusa conta anche senza il ramo: il motivo nomina la PR", async () => {
    const { router, t } = await rebuild09047c0e();
    const body = await (await call(router, "POST", `/api/boards/pX/tasks/${t.id}/review`, { decision: "approve" }))!.json();
    // `prior_commit` is the first trace found (the branch itself is gone from origin and from the checkout).
    expect(body.error).toBe(`consegna mancante: la card non ha nessun commit consegnato (delivery_commit vuoto) sul ramo \`topics/fugitive-cricket\`, ma ha già consegnato codice che non è su main: il commit ${BURLY.slice(0, 12)} consegnato in precedenza (ramo \`topics/burly-stable\`)`);
  });

  test("card di sola risposta: commit nullo senza consegne precedenti chiude done come prima, anche col probe reale", async () => {
    let probed = 0;
    const { router, t, statusOf, measured } = await setup({
      branch: "topics/quiet-answer", commit: null,
      captured: { branch: "topics/quiet-answer", commit: null },
      // Its branch is never pushed (nothing beyond main): origin does not have it, and that must not refuse it.
      probe: async () => { probed += 1; return { branchOnOrigin: false, commitInBranch: null, commitInMain: null }; },
      priorWork: realPriorWork,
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

describe("approve of a card with nothing recorded (8a6718f0)", () => {
  test("a later branch with work outside main: 409, and the rejected branch is not put back", async () => {
    const s = await setup({ branch: "topics/x", commit: "abc1234567890", probe: async () => ON_ORIGIN, priorWork: realPriorWork });
    s.db.prepare(
      "UPDATE tasks SET delivery_branch = NULL, delivery_commit = NULL, prior_branch = 'topics/sent-back', " +
      "past_delivery_branches = 'topics/sent-back topics/later' WHERE id = ?",
    ).run(s.t.id);
    // The later branch carries the work: here it is the local branch of the throwaway checkout.
    git(repo, "branch", "-f", "topics/later", BURLY);
    const r = await call(s.router, "POST", `/api/boards/pX/tasks/${s.t.id}/review`, { decision: "approve" });
    git(repo, "branch", "-D", "topics/later");
    expect(r?.status).toBe(409);
    expect((await r!.json()).error).toContain("topics/later");
    expect(s.statusOf()).toBe("review");
    expect(s.svc.get(s.t.id)!.task.deliveryBranch).toBeNull();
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
  test("commit vuoto: rifiutato solo se la card ha già consegnato codice non su main, e il motivo dice dove", async () => {
    const empty = { projectId: "pX", deliveryBranch: "topics/x", deliveryCommit: null, priorBranch: "topics/old", pastDeliveryBranches: ["topics/old", "topics/x", "topics/older"] };
    const seen: unknown[] = [];
    expect(await deliveryMissingReason(empty, async () => ON_ORIGIN, async (_p, q) => { seen.push(q); return null; })).toBeNull();
    expect(seen).toEqual([{ deliveryBranch: "topics/x", earlierBranches: ["topics/old", "topics/older"], priorCommit: null }]);
    expect(await deliveryMissingReason(empty, async () => ON_ORIGIN, async () => ({ where: "la PR #4203 del ramo `topics/old`" })))
      .toBe("consegna mancante: la card non ha nessun commit consegnato (delivery_commit vuoto) sul ramo `topics/x`, ma ha già consegnato codice che non è su main: la PR #4203 del ramo `topics/old`");
    // A probe that breaks proves nothing.
    expect(await deliveryMissingReason(empty, async () => ON_ORIGIN, async () => { throw new Error("gh down"); })).toBeNull();
  });
    test("nessun ramo di consegna: la guardia non si applica", async () => {
    expect(await deliveryMissingReason({ projectId: "pX", deliveryBranch: null, deliveryCommit: null }, async () => ON_ORIGIN)).toBeNull();
  });
});
