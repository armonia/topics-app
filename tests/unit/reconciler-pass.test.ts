/**
 * The reconciler's core against a simulated world and a real database file: a
 * restart in the middle of every step, and facts that cannot be read.
 * @covers KANBAN-RECON-01, KANBAN-RECON-02
 */
import { afterEach, describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runMigrations } from "../../scripts/lib/db/db";
import { decide } from "../../server/services/reconciler/decide";
import { createLedger } from "../../server/services/reconciler/ledger";
import { createReconcilerPass, EFFECT_GRACE_MS, MAX_ATTEMPTS, MERGE_RETRY_MS } from "../../server/services/reconciler/pass";
import { known, unknown, type ActionKey, type CardFacts, type Step } from "../../server/services/reconciler/types";

const ROOT = join(import.meta.dir, "../..");
const C1 = "a".repeat(40);
const C2 = "b".repeat(40);
const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

function card(over: Partial<CardFacts> = {}): CardFacts {
  return {
    cardId: "card-1", projectId: "p", status: "review", archived: false, round: 1, commit: C1,
    holds: { taken: false, question: null, bounceCap: false, deferredUntil: null, blocked: false, openSteps: false },
    policy: { owners: { work: "ai", review: "ai", approval: "ai", conflict: "ai" }, dispatchOn: true, checksDeclared: true, reviewRequired: true, mergeApproved: true },
    turn: known("none"),
    machine: known({ block: null }),
    quota: known({ spentUntil: null }),
    branch: known({ exists: true, onMain: false }),
    pr: known({ state: "open", conflicting: false, behind: false }),
    checks: known({ state: "pass", commit: C1, attempt: 1 }),
    review: known({ state: "pass", commit: C1 }),
    land: known("idle"),
    ...over,
  };
}

/** The state each step starts from, what requesting it changes, and how it finishes later. */
const STAGES: Record<Step, { start: Partial<CardFacts>; effect(w: CardFacts): void; finish(w: CardFacts): void }> = {
  start_agent: {
    start: { status: "todo", commit: null, round: 0 },
    effect: (w) => { w.status = "in_progress"; w.turn = known("live"); },
    finish: (w) => { w.status = "review"; w.turn = known("none"); w.round = 1; w.commit = C1; },
  },
  measure_checks: {
    start: { checks: known({ state: "unmeasured", commit: null, attempt: 0 }) },
    effect: (w) => { w.checks = known({ state: "running", commit: C1, attempt: 1 }); },
    finish: (w) => { w.checks = known({ state: "pass", commit: C1, attempt: 1 }); },
  },
  review: {
    start: { review: known({ state: "none", commit: null }) },
    effect: (w) => { w.review = known({ state: "running", commit: C1 }); },
    finish: (w) => { w.review = known({ state: "pass", commit: C1 }); },
  },
  bounce: {
    start: { checks: known({ state: "fail", commit: C1, attempt: 1 }) },
    effect: (w) => { w.status = "in_progress"; w.round += 1; w.turn = known("live"); },
    finish: (w) => { w.status = "review"; w.turn = known("none"); w.commit = C2; w.checks = known({ state: "pass", commit: C2, attempt: 1 }); w.review = known({ state: "pass", commit: C2 }); },
  },
  rerun_ci: {
    start: { checks: known({ state: "fail_infra", commit: C1, attempt: 1 }) },
    effect: (w) => { w.checks = known({ state: "running", commit: C1, attempt: 2 }); },
    finish: (w) => { w.checks = known({ state: "pass", commit: C1, attempt: 2 }); },
  },
  rebase_base: {
    start: { pr: known({ state: "open", conflicting: false, behind: true }) },
    effect: (w) => {
      w.commit = C2; w.pr = known({ state: "open", conflicting: false, behind: false });
      w.checks = known({ state: "pass", commit: C2, attempt: 1 }); w.review = known({ state: "pass", commit: C2 });
    },
    finish: () => {},
  },
  merge: {
    start: {},
    effect: (w) => { w.land = known("queued"); },
    finish: (w) => { w.land = known("idle"); w.branch = known({ exists: true, onMain: true }); },
  },
  close: {
    start: { branch: known({ exists: true, onMain: true }) },
    effect: (w) => { w.status = "done"; },
    finish: () => {},
  },
};

function rig(initial: CardFacts) {
  const dir = mkdtempSync(join(tmpdir(), "reconciler-"));
  dirs.push(dir);
  const path = join(dir, "db.sqlite");
  const first = new Database(path);
  runMigrations(first, ROOT);
  createLedger(first).setMode(initial.projectId, "on", 0);
  first.close();

  const world = initial;
  const performed: ActionKey[] = [];
  const clock = { now: 1_000_000 };
  let onPerform: (key: ActionKey) => Promise<void> = async (key) => { STAGES[key.step].effect(world); performed.push(key); };
  /** A new process: new database handle, new ledger, new pass. Only the file and the world survive. */
  const boot = () => {
    const db = new Database(path);
    const ledger = createLedger(db);
    const run = createReconcilerPass({
      ledger,
      facts: { openCards: () => (world.status === "done" ? [] : [world.cardId]), read: async () => structuredClone(world) },
      effects: { perform: (key) => onPerform(key) },
      isActive: () => true,
      now: () => clock.now,
    });
    return { db, ledger, run };
  };
  return {
    world, performed, clock, boot,
    setPerform: (f: typeof onPerform) => { onPerform = f; },
    normal: async (key: ActionKey) => { STAGES[key.step].effect(world); performed.push(key); },
  };
}

/** Every open card must have something next: a step, or a reason with a time to look again. */
function expectNextStep(ledger: ReturnType<typeof createLedger>, now: number) {
  const record = ledger.card("card-1");
  expect(record).not.toBeNull();
  const d = record!.decision;
  expect(["act", "wait", "person"]).toContain(d.kind);
  if (d.kind === "wait" || d.kind === "person") {
    expect(d.reason.length).toBeGreaterThan(0);
    expect(d.resumeAt).toBeGreaterThan(now);
  }
}

const keyOf = (k: ActionKey) => `${k.step}/${k.commit.slice(0, 4)}/${k.round}`;

async function driveToDone(r: ReturnType<typeof rig>, p: ReturnType<ReturnType<typeof rig>["boot"]>, first: Step) {
  // Every effect asked so far now completes.
  for (const k of r.performed) STAGES[k.step].finish(r.world);
  if (!r.performed.some((k) => k.step === first)) STAGES[first].finish(r.world);
  // Read through a function: the passes change the status behind the type checker's back.
  const open = () => (r.world.status as CardFacts["status"]) !== "done";
  for (let i = 0; i < 20 && open(); i++) {
    r.clock.now += 60_000;
    const before = r.performed.length;
    await p.run();
    if (open()) expectNextStep(p.ledger, r.clock.now);
    for (const k of r.performed.slice(before)) STAGES[k.step].finish(r.world);
  }
  r.clock.now += 60_000;
  await p.run(); // settles the last step and lets the card go
  expect(r.world.status).toBe("done");
  expect(p.ledger.openActions("card-1")).toEqual([]);
  expect(p.ledger.card("card-1")).toBeNull();
  expect(r.performed.map(keyOf).length).toBe(new Set(r.performed.map(keyOf)).size);
}

describe("a restart in the middle of each step (KANBAN-RECON-02)", () => {
  for (const step of Object.keys(STAGES) as Step[]) {
    for (const when of ["before", "after"] as const) {
      it(`${step}: restart ${when} the effect, before its outcome is written`, async () => {
        const r = rig(card(STAGES[step].start));
        // The process dies inside the call: it never returns, nothing after it runs.
        let reached!: () => void;
        const inside = new Promise<void>((res) => { reached = res; });
        r.setPerform(async (key) => {
          if (when === "after") await r.normal(key);
          reached();
          await new Promise<never>(() => {});
        });
        const dead = r.boot();
        void dead.run();
        await inside;
        expect(dead.ledger.openActions("card-1").map((a) => [a.step, a.state])).toEqual([[step, "intent"]]);

        r.setPerform(r.normal);
        const alive = r.boot();
        r.clock.now += 60_000;
        await alive.run();
        if (r.world.status !== "done") expectNextStep(alive.ledger, r.clock.now);
        r.clock.now += 60_000;
        await alive.run();

        expect(r.performed.filter((k) => k.step === step).length).toBe(1);
        await driveToDone(r, alive, step);
        expect(r.performed.filter((k) => k.step === step).length).toBe(1);
      });
    }
  }

  it("an accepted request the state never shows is asked again, then handed to a person", async () => {
    const r = rig(card(STAGES.measure_checks.start));
    let calls = 0;
    r.setPerform(async () => { calls += 1; });
    const p = r.boot();
    await p.run();
    await p.run();
    expect(calls).toBe(1);
    for (let i = 0; i < 5; i++) { r.clock.now += EFFECT_GRACE_MS + 1; await p.run(); }
    expect(calls).toBe(MAX_ATTEMPTS);
    expect(p.ledger.card("card-1")!.decision.kind).toBe("person");
  });

  it("a refused effect writes why and waits before trying again", async () => {
    const r = rig(card(STAGES.merge.start));
    r.setPerform(async () => { throw new Error("push rejected"); });
    const p = r.boot();
    await p.run();
    const d = p.ledger.card("card-1")!.decision;
    expect(d).toEqual({ kind: "wait", reason: "merge failed: push rejected", resumeAt: r.clock.now + MERGE_RETRY_MS });
    r.setPerform(r.normal);
    await p.run();
    expect(r.performed).toEqual([]);
    r.clock.now += MERGE_RETRY_MS + 1;
    await p.run();
    expect(r.performed.map((k) => k.step)).toEqual(["merge"]);
  });

  it("two calls at once share one pass", async () => {
    const r = rig(card(STAGES.merge.start));
    const p = r.boot();
    await Promise.all([p.run(), p.run()]);
    expect(r.performed.length).toBe(1);
  });
});

describe("a fact that cannot be read (KANBAN-RECON-01)", () => {
  const red = { checks: known({ state: "fail" as const, commit: C1, attempt: 1 }) };
  const cases: Array<[string, Partial<CardFacts>]> = [
    ["git, on a red card", { ...red, branch: unknown("git did not answer") }],
    ["GitHub, on a red card", { ...red, pr: unknown("GitHub did not answer") }],
    ["git, on a green card", { branch: unknown("git did not answer") }],
    ["GitHub, on a green card", { pr: unknown("GitHub did not answer") }],
    ["the checks", { checks: unknown("no answer") }],
    ["the agent's turn", { status: "todo", turn: unknown("no answer") }],
  ];
  for (const [name, over] of cases) {
    it(`${name}: no action, a reason and a time to resume`, async () => {
      const r = rig(card(over));
      const p = r.boot();
      await p.run();
      expect(r.performed).toEqual([]);
      const d = p.ledger.card("card-1")!.decision;
      expect(d.kind).toBe("wait");
      expect(d.kind === "wait" && d.reason.startsWith("cannot read")).toBe(true);
      expect(d.kind === "wait" && d.resumeAt > r.clock.now).toBe(true);
    });
  }

  it("unreadable after a restart: the open action is kept, not redone", async () => {
    const r = rig(card(STAGES.merge.start));
    const p = r.boot();
    p.ledger.claim({ cardId: "card-1", step: "merge", commit: C1, round: 1 }, r.clock.now);
    r.world.pr = unknown("GitHub did not answer");
    await p.run();
    expect(r.performed).toEqual([]);
    expect(p.ledger.openActions("card-1").map((a) => a.state)).toEqual(["intent"]);
    expect(p.ledger.card("card-1")!.decision.kind).toBe("wait");
  });

  it("a read that hangs is a read that failed, and the resume time does not slide", async () => {
    const r = rig(card());
    const db = r.boot().db;
    const ledger = createLedger(db);
    const run = createReconcilerPass({
      ledger, isActive: () => true, now: () => r.clock.now, readTimeoutMs: 5,
      facts: { openCards: () => ["card-1"], read: () => new Promise<never>(() => {}) },
      effects: { perform: async () => { throw new Error("must not act"); } },
    });
    await run();
    const first = ledger.card("card-1")!.decision;
    expect(first.kind === "wait" && first.reason).toBe("cannot read the card: no answer in 5 ms");
    r.clock.now += 60_000;
    await run();
    expect(ledger.card("card-1")!.decision).toEqual(first);
  });
});

describe("the decision (KANBAN-RECON-01)", () => {
  it("every open state has a next step or a reason with a time", () => {
    for (const status of ["backlog", "todo", "in_progress", "review"] as const) {
      for (const turn of ["live", "none"] as const) {
        for (const mergeApproved of [true, false]) {
          for (const commit of [null, C1]) {
            const d = decide(card({ status, commit, turn: known(turn), policy: { ...card().policy, mergeApproved } }), 0);
            expect(d.kind).not.toBe("none");
            if (d.kind === "wait" || d.kind === "person") expect(d.resumeAt).toBeGreaterThan(0);
          }
        }
      }
    }
  });

  it("closed cards have nothing left", () => {
    expect(decide(card({ status: "done" }), 0)).toEqual({ kind: "none" });
    expect(decide(card({ archived: true }), 0)).toEqual({ kind: "none" });
  });

  it("only the primary server reconciles", async () => {
    const r = rig(card());
    const db = r.boot().db;
    let reads = 0;
    await createReconcilerPass({
      ledger: createLedger(db), isActive: () => false,
      facts: { openCards: () => { reads += 1; return ["card-1"]; }, read: async () => card() },
    })();
    expect(reads).toBe(0);
  });
});
