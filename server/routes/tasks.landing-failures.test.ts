/**
 * A LAND THAT FAILS DOES NOT CLOSE THE CARD.  @covers LAND-05
 *
 * One subject: every way `tryMerge` can say no — conflict, commits it cannot
 * isolate, a dirty host checkout, an unresolvable repo, nothing to land — and
 * where the card ends up in each case. The distinction that matters is between
 * a failure the agent can repair (back to in_progress, with the instruction)
 * and one that belongs to the host (stays in review, and nobody bounces work
 * back to an agent that did not cause it).
 *
 * Split out of `tasks.landing.test.ts` on 17/09, when that file had blown
 * through `check:bloat` at 1,076 lines; the harness is still
 * `tasks-test-support.ts`.
 */
import { test, expect, describe } from "bun:test";
import type { Database } from "bun:sqlite";
import { createTasksRouter } from "./tasks";
import { createTaskService } from "../services/tasks";
import { parseStatusEvent } from "../../shared/board";
import { freshDb, makeCtx, call } from "./tasks-test-support";

describe("un land fallito dice perche', e non lascia la card in done", () => {
  /** A card in review with a real delivery: the state «Landa su main» is clicked from. */
  async function reviewTask(db: Database, router: ReturnType<typeof createTasksRouter>): Promise<string> {
    db.run("INSERT INTO topics (id) VALUES ('top-1')");
    const t = await (await call(router, "POST", "/api/boards/pX/tasks", { text: "feature" }))!.json();
    db.prepare("UPDATE tasks SET assigned_topic_id = 'top-1', status = 'review' WHERE id = ?").run(t.id);
    db.prepare("INSERT INTO task_comments (id, task_id, author, content, kind, created_at) VALUES ('c1', ?, 'claude', 'consegna', 'comment', ?)")
      .run(t.id, new Date().toISOString());
    return t.id;
  }

  test("un land in CONFLITTO ritira la card da done dicendo perché, e firma la macchina", async () => {
    // The history line read «user → In corso» (allow-italian: the status line is
    // verbatim board text), identical to the one a human writes when pulling a
    // delivery back by hand — except here the human had clicked «Landa su main»
    // and it is the merge that pulled it back. The reviewer saw a reversal with
    // no cause and the wrong author on it.
    const db = freshDb(); const broadcasts: unknown[] = []; const resumed: Array<[string, string]> = [];
    const autoMerge = {
      tryMerge: async () => ({ status: "conflict" }),
      buildClient: async () => ({ code: 0, stderr: "" }),
    } as any;
    const dispatcher = {
      onEnterTodo() {}, onLeaveTodo() {}, onBlockerDone() {},
      resume: async (id: string, msg: string) => { resumed.push([id, msg]); },
    } as any;
    const router = createTasksRouter(makeCtx(db, broadcasts), dispatcher, { autoMerge });

    const id = await reviewTask(db, router);
    await call(router, "POST", `/api/boards/pX/tasks/${id}/land`, {});
    await new Promise((r) => setTimeout(r, 10)); // the land runs fire-and-forget

    const svc = createTaskService(db);
    const t = svc.get(id)!;
    expect(t.task.status).toBe("in_progress");     // never closed: sent back to reconcile
    const ev = t.comments.filter((c) => c.kind === "status").at(-1)!;
    expect(ev.author).toBe("system");              // not «user»: no human moved it
    // `from: "review"` and no longer `from: "done"`: the land does not approve
    // before landing, so the card never touches `done` at all.
    expect(parseStatusEvent(ev.content)).toEqual({
      from: "review", to: "in_progress", reason: "il land ha fatto conflitto con main",
    });
    // And the agent restarts with the instruction, as before.
    expect(resumed.length).toBe(1);
    expect(resumed[0]![1]).toContain("conflitto");
    // The instruction names the RIGHT move: rebase your own branch. It used to
    // offer a merge as an alternative, and the merge did not clear the conflict
    // — three cards stayed stuck there until it was explained by hand.
    expect(resumed[0]![1]).toContain("git rebase main");
    expect(resumed[0]![1]).not.toContain("git merge main");
  });

  /**
   * The 11/08 failure (card `2e6964cb`): the land did NOT work and the thread
   * said so honestly, while the STATUS said the opposite. The thread line was
   * «Land NON riuscito … Il branch del task NON è su main» (allow-italian: it is
   * the note verbatim). On the board the card sat in Done like every other,
   * which is the one column nobody reopens, with the code outside main and a
   * worktree GC free to prune that branch.
   */
  async function landSkipping(code: string | undefined, setup?: (d: Database, id: string) => void): Promise<{ id: string; db: Database; resumed: Array<[string, string]>; rt: ReturnType<typeof createTasksRouter> }> {
    const d = freshDb(); const b: any[] = []; const r: Array<[string, string]> = [];
    const autoMerge = {
      tryMerge: async () => ({ status: "skipped", reason: "non so quali commit siano suoi", code }),
      buildClient: async () => ({ code: 0, stderr: "" }),
    } as any;
    const dispatcher = {
      onEnterTodo() {}, onLeaveTodo() {}, onBlockerDone() {},
      resume: async (id: string, msg: string) => { r.push([id, msg]); },
    } as any;
    const rt = createTasksRouter(makeCtx(d, b), dispatcher, { autoMerge });
    d.run("INSERT INTO topics (id) VALUES ('top-s')");
    const t = await (await call(rt, "POST", "/api/boards/pX/tasks", { text: "feature" }))!.json();
    d.prepare("UPDATE tasks SET assigned_topic_id='top-s', status='review' WHERE id = ?").run(t.id);
    d.prepare("INSERT INTO task_comments (id, task_id, author, content, kind, created_at) VALUES ('cs', ?, 'claude', 'consegna', 'comment', ?)")
      .run(t.id, new Date().toISOString());
    setup?.(d, t.id);
    await call(rt, "POST", `/api/boards/pX/tasks/${t.id}/land`, {});
    await new Promise((res) => setTimeout(res, 20)); // the land runs fire-and-forget
    return { id: t.id, db: d, resumed: r, rt };
  }

  test("un land che NON isola i commit ritira la card da done, con la ragione nello STATO", async () => {
    const { id, db: d, resumed: r } = await landSkipping("unisolable");
    const t = createTaskService(d).get(id)!;
    expect(t.task.status).toBe("in_progress");          // does NOT stay in Done
    const ev = t.comments.filter((c) => c.kind === "status").at(-1)!;
    expect(ev.author).toBe("system");                   // the machine pulled it back, not the human
    // The reason lives in the history line, not only in the thread: the thread
    // is read by opening the card, the status is visible from the board.
    expect(parseStatusEvent(ev.content)).toEqual({
      from: "review", to: "in_progress", reason: "il land non ha saputo isolare i commit della card",
    });
    // And the agent restarts with the move that repairs the branch.
    expect(r.length).toBe(1);
    expect(r[0]![1]).toContain("git rebase main");
  });

  test("un land fallito per colpa dell'OSPITE torna in review (l'agente non può ripararlo)", async () => {
    const { id, db: d, resumed: r } = await landSkipping("dirty-checkout");
    expect(createTaskService(d).get(id)!.task.status).toBe("review");
    expect(r).toEqual([]);
  });

  test("un land in attesa della merge queue non è un fallimento: niente nota, stage fermo, nessun rimando", async () => {
    const { id, db: d, resumed: r } = await landSkipping("pull-request-waiting-ci");
    const t = createTaskService(d).get(id)!;
    expect(t.task.status).toBe("review");
    expect(t.task.humanAsk ?? "").toBe("");
    expect(t.task.landingState ?? null).toBeNull();
    expect(t.comments.some((c) => c.content.includes("Land NON riuscito"))).toBe(false);
    expect(r).toEqual([]);
  });

  test("un land in attesa lascia UNA riga sulla card per motivo, non una a ogni giro (21/12, card bab67915)", async () => {
    const { id, db: d, rt } = await landSkipping("pull-request-waiting-ci");
    const lines = () => createTaskService(d).get(id)!.comments.filter((c) => c.content.startsWith("Land in attesa: non so quali commit siano suoi"));
    expect(lines().length).toBe(1);
    await call(rt, "POST", `/api/boards/pX/tasks/${id}/land`, {});
    await new Promise((res) => setTimeout(res, 20));
    expect(lines().length).toBe(1);
  });

  /**
   * The third face of the same defect, measured 12/08 on `ee5ebbb4`: the card
   * DECLARED a branch (`delivery_branch`, and it existed) but the land could
   * not resolve where to land it. As long as that case answered `no-branch`,
   * the card stayed closed with the code outside main; now it has a code of its
   * own, and that code pulls the card back.
   */
  test("ramo dichiarato ma checkout introvabile: la card NON resta in done", async () => {
    const { id, db: d, resumed: r } = await landSkipping("repo-unresolved");
    expect(createTaskService(d).get(id)!.task.status).toBe("review");
    expect(r).toEqual([]);
  });

  test("«non c'era niente da atterrare» dopo un land chiesto da una persona: la card si chiude, con la nota", async () => {
    // A person's land is an explicit approval; a branch that carries no code
    // has nothing to merge, so the card closes with the reason instead of
    // staying in review for an approval that would only land again.
    const { id, db: d, rt } = await landSkipping("no-branch");
    const t = createTaskService(d).get(id)!;
    expect(t.task.status).toBe("done");
    expect(t.comments.some((c) => c.content.includes("Niente da fondere"))).toBe(true);
    // The reply a caller reads never says "accepted" for a land that did not happen.
    const settled = await (await call(rt, "GET", `/api/boards/pX/tasks/${id}/land`))!.json();
    expect(settled.landing?.reason ?? "").not.toMatch(/accettat/i);
    expect(settled.landing?.reason ?? "").toContain("NON risulta su main");
  });

  /**
   * A HUMAN-CLOSED CARD STAYS CLOSED, even when its land fails. @covers LAND-05
   *
   * Card 7ce15e25 ("Studio software…"): closed by a person on 10/11, bounced
   * back to Review on its own the moment its (stale) delivery branch failed
   * to land, through the very `actor: "human"` impersonation this file's
   * other tests rely on to get a MACHINE-closed card back from an agent
   * closing its own cards. The impersonation is correct there; it is not
   * correct here, because the one thing it was built to walk around — "no
   * agent reopens a card a human closed" — is exactly what this retraction
   * is doing, just with a different door.
   */
  async function doneTaskClosedByHuman(code: string | undefined): Promise<{ id: string; db: Database; resumed: Array<[string, string]> }> {
    const d = freshDb(); const b: any[] = []; const r: Array<[string, string]> = [];
    const autoMerge = {
      tryMerge: async () => (code === undefined ? { status: "conflict" } : { status: "skipped", reason: "non so quali commit siano suoi", code }),
      buildClient: async () => ({ code: 0, stderr: "" }),
    } as any;
    const dispatcher = {
      onEnterTodo() {}, onLeaveTodo() {}, onBlockerDone() {},
      resume: async (id: string, msg: string) => { r.push([id, msg]); },
    } as any;
    const rt = createTasksRouter(makeCtx(d, b), dispatcher, { autoMerge });
    d.run("INSERT INTO topics (id) VALUES ('top-h')");
    const t = await (await call(rt, "POST", "/api/boards/pX/tasks", { text: "studio software" }))!.json();
    d.prepare("UPDATE tasks SET assigned_topic_id='top-h', status='done', done_actor='human' WHERE id = ?").run(t.id);
    await call(rt, "POST", `/api/boards/pX/tasks/${t.id}/land`, {});
    await new Promise((res) => setTimeout(res, 20)); // the land runs fire-and-forget
    return { id: t.id, db: d, resumed: r };
  }

  test("CONFLITTO su una card chiusa da una persona: resta chiusa, nessun agente si risveglia", async () => {
    const { id, db: d, resumed: r } = await doneTaskClosedByHuman(undefined);
    expect(createTaskService(d).get(id)!.task.status).toBe("done");
    expect(r).toEqual([]);
    const t = createTaskService(d).get(id)!;
    expect(t.comments.some((c) => c.content.includes("l'ha chiusa una persona"))).toBe(true);
  });

  test("land che non isola i commit su una card chiusa da una persona: resta chiusa, nessun resume", async () => {
    const { id, db: d, resumed: r } = await doneTaskClosedByHuman("unisolable");
    expect(createTaskService(d).get(id)!.task.status).toBe("done");
    expect(r).toEqual([]);
    const t = createTaskService(d).get(id)!;
    expect(t.comments.some((c) => c.content.includes("l'ha chiusa una persona"))).toBe(true);
  });

  // 26/12, 3085177d and 44208ce6: closed by the coordinator, reopened by a failed land.
  for (const code of [undefined, "unisolable", "merge-failed"]) {
    test(`land failing (${code ?? "conflict"}) on a card the coordinator closed: it stays done and says what is left`, async () => {
      const d = freshDb(); const r: string[] = [];
      const autoMerge = {
        tryMerge: async () => (code === undefined ? { status: "conflict" } : { status: "skipped", reason: "no", code }),
        buildClient: async () => ({ code: 0, stderr: "" }),
      } as any;
      const dispatcher = {
        onEnterTodo() {}, onLeaveTodo() {}, onBlockerDone() {},
        resume: async (id: string) => { r.push(id); },
      } as any;
      const rt = createTasksRouter(makeCtx(d, []), dispatcher, { autoMerge });
      d.run("INSERT INTO topics (id) VALUES ('top-h')");
      const t = await (await call(rt, "POST", "/api/boards/pX/tasks", { text: "closed by the coordinator" }))!.json();
      d.prepare("UPDATE tasks SET assigned_topic_id='top-h', status='done', done_actor='agent', delivery_branch='topics/left', delivery_commit='abcdef1234567890' WHERE id = ?").run(t.id);
      await call(rt, "POST", `/api/boards/pX/tasks/${t.id}/land`, {});
      await new Promise((res) => setTimeout(res, 20));
      const after = createTaskService(d).get(t.id)!;
      expect(after.task.status).toBe("done");
      expect(r).toEqual([]);
      expect(after.comments.some((c) => c.content.includes("La card resta chiusa") && c.content.includes("topics/left"))).toBe(true);
    });
  }

  /** A card a person closed, and a land whose merge step does `during()` and then `outcome`. */
  async function landWithHook(
    during: (d: Database, id: string) => void,
    outcome: "throw" | "conflict",
  ): Promise<{ id: string; db: Database; resumed: Array<[string, string]> }> {
    const d = freshDb(); const b: any[] = []; const r: Array<[string, string]> = [];
    let landing = "";
    const autoMerge = {
      tryMerge: async () => {
        during(d, landing);
        if (outcome === "throw") throw new Error("boom");
        return { status: "conflict" };
      },
      buildClient: async () => ({ code: 0, stderr: "" }),
    } as any;
    const dispatcher = {
      onEnterTodo() {}, onLeaveTodo() {}, onBlockerDone() {},
      resume: async (id: string, msg: string) => { r.push([id, msg]); },
    } as any;
    const rt = createTasksRouter(makeCtx(d, b), dispatcher, { autoMerge });
    d.run("INSERT INTO topics (id) VALUES ('top-h')");
    const t = await (await call(rt, "POST", "/api/boards/pX/tasks", { text: "studio software" }))!.json();
    landing = t.id;
    d.prepare("UPDATE tasks SET assigned_topic_id='top-h', status='done', done_actor='human' WHERE id = ?").run(t.id);
    await call(rt, "POST", `/api/boards/pX/tasks/${t.id}/land`, {});
    await new Promise((res) => setTimeout(res, 30));
    return { id: t.id, db: d, resumed: r };
  }

  test("un land che LANCIA su una card chiusa da una persona: resta chiusa", async () => {
    const { id, db: d } = await landWithHook(() => {}, "throw");
    expect(createTaskService(d).get(id)!.task.status).toBe("done");
  });

  test("il proprietario riapre MENTRE il land gira e poi va in conflitto: l'agente riparte", async () => {
    const { id, db: d, resumed: r } = await landWithHook(
      (db, taskId) => { db.prepare("UPDATE tasks SET status='review', done_actor=NULL WHERE id = ?").run(taskId); },
      "conflict",
    );
    expect(r.length).toBe(1);
    expect(r[0]![0]).toBe(id);
    const t = createTaskService(d).get(id)!;
    expect(t.comments.some((c) => c.content.includes("l'ha chiusa una persona"))).toBe(false);
  });

  // 12/11, 17436204 and 403aad1f: a card that ran on another machine comes back
  // with no delivery columns and its branch only in `priorBranch`. The branch
  // missing here and on origin is a loss, not "nothing to land": the card goes
  // back to review (from done too) instead of being accepted.
  for (const start of ["review", "done"] as const) {
    test(`ramo mancante con priorBranch dichiarato: la card (${start}) torna in review, mai accettata`, async () => {
      const { id, db: d } = await landSkipping("branch-missing", (db, taskId) => {
        db.prepare("UPDATE tasks SET prior_branch = 'topics/vexing-thorn', delivery_commit = NULL, status = ? WHERE id = ?").run(start, taskId);
      });
      const t = createTaskService(d).get(id)!;
      expect(t.task.status).toBe("review");
      expect(t.comments.some((c) => c.content.includes("Niente da atterrare"))).toBe(false);
    });
  }

  test("un priorBranch vecchio non conta se il land ha cercato il deliveryBranch: la card done resta done", async () => {
    const { id, db: d } = await landSkipping("branch-missing", (db, taskId) => {
      db.prepare("UPDATE tasks SET delivery_branch = 'topics/round2', prior_branch = 'topics/round1', delivery_commit = NULL, status = 'done' WHERE id = ?").run(taskId);
    });
    expect(createTaskService(d).get(id)!.task.status).toBe("done");
  });

  test("ramo mancante senza priorBranch e senza commit di consegna resta il caso «niente da atterrare»", async () => {
    const { id, db: d } = await landSkipping("branch-missing", (db, taskId) => {
      db.prepare("UPDATE tasks SET delivery_commit = NULL WHERE id = ?").run(taskId);
    });
    const t = createTaskService(d).get(id)!;
    expect(t.comments.some((c) => c.content.includes("Niente da fondere"))).toBe(true);
  });
});
