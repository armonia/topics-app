/**
 * A land that stops to WAIT for the bar is not a refused land. Card 654356a5 (13/12): approved with no
 * checks, the bar was queued on its commit and the land answered "lands by itself once green", but the
 * CI phase read the "skipped" outcome as a refusal, cleared the land intent and asked a person. The
 * green 25 minutes later found no decision to resume and the pull request stayed a draft.
 *
 * @covers LAND-16
 * @covers LAND-23
 */
import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { createTasksRouter } from "./tasks";
import { createTaskService } from "../services/tasks";
import { freshDb, makeCtx, call, setCiPhaseMode } from "./tasks-test-support";

describe("land waiting for a queued bar", () => {
  let db: Database;
  beforeEach(() => { db = freshDb(); });

  test("merge queue on, delivery never measured: the decision to land survives and nobody is asked", async () => {
    const merges: string[] = [];
    const am = {
      tryMerge: async (id: string) => { merges.push(id); return { status: "skipped", code: "auto-land-stopped", reason: "stopped" }; },
      buildClient: async () => ({ code: 0, stderr: "" }),
    } as any;
    setCiPhaseMode(db, "before");
    const r = createTasksRouter(makeCtx(db, []), undefined, { autoMerge: am, mergeQueueMode: async () => "on", integrationCollectMs: 1,
      integrationMeasure: async () => { throw new Error("the merge queue is the measure"); } } as any);
    db.run("INSERT INTO topics (id) VALUES ('top-q')");
    db.run("INSERT OR REPLACE INTO board_settings (project_id, review_checks, dispatch_auto_merge) VALUES ('pX', ?, 1)",
      [JSON.stringify([{ name: "gates", cmd: "true" }, { name: "unit", cmd: "github-ci:unit" }])]);
    const t = await (await call(r, "POST", "/api/boards/pX/tasks", { text: "mural" }))!.json();
    db.prepare("UPDATE tasks SET assigned_topic_id='top-q', status='review', delivery_branch='topics/mural', delivery_commit='7bbc6dfa', checks_state=NULL, checks_json=NULL WHERE id = ?").run(t.id);

    await call(r, "POST", `/api/boards/pX/tasks/${t.id}/land`, {});
    await new Promise((res) => setTimeout(res, 300));

    expect(merges).toEqual([]);
    const after = createTaskService(db).get(t.id)!;
    expect(after.comments.some((c) => c.content.includes("La merge queue di GitHub è accesa"))).toBe(true);
    expect(after.comments.some((c) => c.content.includes("ho accodato la barra sul suo commit"))).toBe(true);
    expect(after.task.status).toBe("review");
    expect(after.task.landIntent).toBe("human");
    expect((after.task.humanAsk ?? "").trim()).toBe("");
  });

  test("a wait with no verdict past the cap goes to a person, with the reason", async () => {
    const am = {
      tryMerge: async () => ({ status: "skipped", code: "auto-land-stopped", reason: "stopped" }),
      buildClient: async () => ({ code: 0, stderr: "" }),
    } as any;
    setCiPhaseMode(db, "before");
    const r = createTasksRouter(makeCtx(db, []), undefined, { autoMerge: am, mergeQueueMode: async () => "on", integrationCollectMs: 1,
      landWaitCapMs: 0, integrationMeasure: async () => { throw new Error("the merge queue is the measure"); } } as any);
    db.run("INSERT INTO topics (id) VALUES ('top-q')");
    db.run("INSERT OR REPLACE INTO board_settings (project_id, review_checks, dispatch_auto_merge) VALUES ('pX', ?, 1)",
      [JSON.stringify([{ name: "gates", cmd: "true" }, { name: "unit", cmd: "github-ci:unit" }])]);
    const t = await (await call(r, "POST", "/api/boards/pX/tasks", { text: "mural" }))!.json();
    db.prepare("UPDATE tasks SET assigned_topic_id='top-q', status='review', delivery_branch='topics/mural', delivery_commit='7bbc6dfa', checks_state=NULL, checks_json=NULL WHERE id = ?").run(t.id);

    // A cap of zero: the very first wait (the same one the test above keeps) is already past it.
    await call(r, "POST", `/api/boards/pX/tasks/${t.id}/land`, {});
    await new Promise((res) => setTimeout(res, 300));
    const after = createTaskService(db).get(t.id)!.task;
    expect(after.humanAsk ?? "").toContain("aspetta un verdetto della barra");
    expect(after.landIntent ?? null).toBeNull();
  });
});

describe("land wait: refusals and the clock", () => {
  let db: Database;
  beforeEach(() => { db = freshDb(); });

  async function board(extra: Record<string, unknown> = {}, checks: Array<{ name: string; cmd: string }> = [{ name: "gates", cmd: "true" }, { name: "unit", cmd: "github-ci:unit" }]) {
    const merges: string[] = [];
    let sweep: (() => Promise<number>) | null = null;
    let mergeAnswer: Record<string, unknown> = { status: "skipped", code: "auto-land-stopped", reason: "stopped" };
    const am = {
      tryMerge: async (id: string) => { merges.push(id); return mergeAnswer; },
      buildClient: async () => ({ code: 0, stderr: "" }),
    } as any;
    setCiPhaseMode(db, "before");
    const r = createTasksRouter(makeCtx(db, []), undefined, { autoMerge: am, mergeQueueMode: async () => "on", integrationCollectMs: 1,
      onAutoLand: (api: { sweepAutoLand: () => Promise<number> }) => { sweep = api.sweepAutoLand; },
      integrationMeasure: async () => { throw new Error("the merge queue is the measure"); }, ...extra } as any);
    db.run("INSERT INTO topics (id) VALUES ('top-q')");
    db.run("INSERT OR REPLACE INTO board_settings (project_id, review_checks, dispatch_auto_merge) VALUES ('pX', ?, 1)",
      [JSON.stringify(checks)]);
    const t = await (await call(r, "POST", "/api/boards/pX/tasks", { text: "mural" }))!.json();
    db.prepare("UPDATE tasks SET assigned_topic_id='top-q', status='review', delivery_branch='topics/mural', delivery_commit='7bbc6dfa', checks_state=NULL, checks_json=NULL WHERE id = ?").run(t.id);
    const land = async () => {
      await call(r, "POST", `/api/boards/pX/tasks/${t.id}/land`, {});
      await new Promise((res) => setTimeout(res, 300));
    };
    const outcome = async () => ((await (await call(r, "GET", `/api/boards/pX/tasks/${t.id}/land`))!.json()) as any).landing?.outcome;
    return { r, id: t.id as string, merges, land, outcome, setMerge: (a: Record<string, unknown>) => { mergeAnswer = a; }, sweep: () => sweep!() };
  }

  test("a card with a question for a person queues no bar: the land refuses with that reason, it does not wait", async () => {
    // No CI row: the land runs at once, so entering the CI phase does not clear the question first.
    const b = await board({ mergeQueueMode: async () => "off" }, [{ name: "gates", cmd: "true" }]);
    createTaskService(db).update({ taskId: b.id, actor: "human", by: "system", projectId: "pX", patch: { humanAsk: "serve il tuo ok sul testo" } });
    expect(createTaskService(db).get(b.id)!.task.humanAsk).toBe("serve il tuo ok sul testo");
    await b.land();
    const after = createTaskService(db).get(b.id)!;
    expect(after.comments.some((c) => c.content.includes("ho accodato la barra"))).toBe(false);
    expect(after.comments.some((c) => c.content.includes("Land rifiutato") && c.content.includes("domanda per una persona"))).toBe(true);
    // A refusal, not a wait: the CI phase reads "waiting" as "keep the decision and stay still".
    expect(await b.outcome()).toBe("skipped");
  });

  test("a card with no delivered branch queues no bar: refused with that reason", async () => {
    const b = await board();
    db.prepare("UPDATE tasks SET delivery_branch=NULL WHERE id = ?").run(b.id);
    await b.land();
    const after = createTaskService(db).get(b.id)!;
    expect(after.comments.some((c) => c.content.includes("ho accodato la barra"))).toBe(false);
    expect(after.comments.some((c) => c.content.includes("Land rifiutato") && c.content.includes("ramo consegnato"))).toBe(true);
    expect(await b.outcome()).toBe("skipped");
  });

  test("a queued bar is a wait: the land answers waiting, not skipped", async () => {
    // No CI row: the land runs at once and its ticket settles with the land's own answer.
    const b = await board({ mergeQueueMode: async () => "off" }, [{ name: "gates", cmd: "true" }]);
    await b.land();
    expect(await b.outcome()).toBe("waiting");
  });

  describe("the wait cap on a fake clock", () => {
    const T0 = new Date("2026-12-14T09:00:00Z").getTime();
    afterEach(() => { setSystemTime(); });

    test("before the cap the card keeps waiting, past it the land hands the card to a person", async () => {
      const b = await board({ landWaitCapMs: 3 * 60 * 60_000 });
      setSystemTime(new Date(T0));
      await b.land();
      setSystemTime(new Date(T0 + 2 * 60 * 60_000));
      await b.land();
      let task = createTaskService(db).get(b.id)!.task;
      expect((task.humanAsk ?? "").trim()).toBe("");
      expect(task.landIntent).toBe("human");
      setSystemTime(new Date(T0 + 3 * 60 * 60_000 + 1));
      await b.land();
      task = createTaskService(db).get(b.id)!.task;
      expect(task.humanAsk ?? "").toContain("aspetta un verdetto della barra");
      expect(task.humanAsk ?? "").toContain("(3 giri)");
      expect(task.landIntent ?? null).toBeNull();
    });
  });

  test("a land that got past the wait clears the clock: a later wait starts fresh", async () => {
    const T0 = new Date("2026-12-14T09:00:00Z").getTime();
    try {
      const b = await board({ mergeQueueMode: async () => "off", landWaitCapMs: 3 * 60 * 60_000 }, [{ name: "gates", cmd: "true" }]);
      setSystemTime(new Date(T0));
      await b.land();
      // The bar answers green: this land reaches the merge, so the wait is over.
      db.prepare("UPDATE tasks SET checks_state='pass', checks_commit='7bbc6dfa', checks_json=? WHERE id = ?")
        .run(JSON.stringify([{ name: "gates", cmd: "true", ok: true, code: 0, ms: 1, timedOut: false }]), b.id);
      setSystemTime(new Date(T0 + 60_000));
      await b.land();
      expect(b.merges.length).toBe(1);
      // A new commit with no bar, past the cap since the FIRST wait: a new wait, nobody asked.
      db.prepare("UPDATE tasks SET checks_state=NULL, checks_json=NULL, checks_commit=NULL, human_ask=NULL WHERE id = ?").run(b.id);
      setSystemTime(new Date(T0 + 3 * 60 * 60_000 + 1));
      await b.land();
      expect((createTaskService(db).get(b.id)!.task.humanAsk ?? "").trim()).toBe("");
    } finally { setSystemTime(); }
  });

  test("a base that cannot be refreshed is retried, and after three lands in a row the card goes to a person", async () => {
    const b = await board({ mergeQueueMode: async () => "off" }, [{ name: "gates", cmd: "true" }]);
    db.prepare("UPDATE tasks SET checks_state='pass', checks_commit='7bbc6dfa', checks_json=? WHERE id = ?")
      .run(JSON.stringify([{ name: "gates", cmd: "true", ok: true, code: 0, ms: 1, timedOut: false }]), b.id);
    b.setMerge({ status: "skipped", code: "base-unrefreshed", reason: "base non aggiornata: fetch fallito" });
    await b.land();
    await b.land();
    expect((createTaskService(db).get(b.id)!.task.humanAsk ?? "").trim()).toBe("");
    await b.land();
    expect(b.merges.length).toBe(3);
    expect(createTaskService(db).get(b.id)!.task.humanAsk ?? "").toContain("non riesce ad aggiornare main");
  });

  test("the wait clock restarts when the card leaves review, like the stale-base one", async () => {
    const b = await board({ landWaitCapMs: 600 });
    await b.land();
    expect((createTaskService(db).get(b.id)!.task.humanAsk ?? "").trim()).toBe("");
    db.prepare("UPDATE tasks SET status='in_progress' WHERE id = ?").run(b.id);
    await b.sweep();
    await new Promise((res) => setTimeout(res, 500));
    db.prepare("UPDATE tasks SET status='review', human_ask=NULL, checks_state=NULL WHERE id = ?").run(b.id);
    // Past the cap since the FIRST wait, but the card left review in between: a fresh wait, nobody asked.
    await b.land();
    expect((createTaskService(db).get(b.id)!.task.humanAsk ?? "").trim()).toBe("");
  });
});

describe("the sweep's land and a person's land at the same moment", () => {
  test("one land, one merge: both doors share the per-card ticket of the landing queue", async () => {
    const db = freshDb();
    let release!: () => void;
    const held = new Promise<void>((res) => { release = res; });
    const merges: string[] = [];
    let sweep: (() => Promise<number>) | null = null;
    const am = {
      tryMerge: async (id: string) => { merges.push(id); await held; return { status: "skipped", code: "auto-land-stopped", reason: "stopped" }; },
      buildClient: async () => ({ code: 0, stderr: "" }),
    } as any;
    const r = createTasksRouter(makeCtx(db, []), undefined, { autoMerge: am,
      onAutoLand: (api: { sweepAutoLand: () => Promise<number> }) => { sweep = api.sweepAutoLand; } } as any);
    db.run("INSERT INTO topics (id) VALUES ('top-q')");
    db.run("INSERT OR REPLACE INTO board_settings (project_id, review_checks, dispatch_auto_merge) VALUES ('pX', ?, 1)",
      [JSON.stringify([{ name: "gates", cmd: "true" }])]);
    const t = await (await call(r, "POST", "/api/boards/pX/tasks", { text: "mural" }))!.json();
    db.prepare("UPDATE tasks SET assigned_topic_id='top-q', status='review', land_intent='human', delivery_branch='topics/mural', delivery_commit='7bbc6dfa', checks_state='pass', checks_commit='7bbc6dfa' WHERE id = ?").run(t.id);

    await Promise.all([call(r, "POST", `/api/boards/pX/tasks/${t.id}/land`, {}), sweep!(), call(r, "POST", `/api/boards/pX/tasks/${t.id}/land`, {})]);
    await new Promise((res) => setTimeout(res, 200));
    expect(merges).toEqual([t.id]);
    release();
    await new Promise((res) => setTimeout(res, 200));
    expect(merges).toEqual([t.id]);
  });
});
