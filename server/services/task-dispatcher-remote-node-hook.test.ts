/**
 * The remote lane, `node-run` hook: it runs before the card leaves for the node,
 * and a veto keeps the card in the queue and feeds the wake breaker.
 *
 * @covers HOOKS-02
 * @covers LOSSLESS-04
 */
import { describe, it, expect, afterEach } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLifecycleHooks, type LifecycleHookPayload, type LifecycleHookRunner } from "./lifecycle-hooks";
import { NODE_DEAD_POLLS } from "./task-dispatcher-remote-node";
import { NodeError } from "./node-client";
import { wakeBreaker, nodeBlocked } from "./wake-breaker";
import { hangBreaker } from "./task-dispatcher-remote-node";
import { PID, TASK, MACHINE, BASE_URL, report, harness, flush, poll, dispatch } from "./task-dispatcher-remote-node-test-support";

// Both breakers are shared singletons across every test in this file.
afterEach(() => {
  wakeBreaker.success(MACHINE);
  hangBreaker.success(MACHINE);
});

describe("l'hook node-run gira prima che la card parta sul nodo", () => {
  /** A runner that records every call and answers with a fixed outcome. */
  function hookFake(outcome: Awaited<ReturnType<LifecycleHookRunner["run"]>>, order?: string[]) {
    const seen: { event: string; payload: LifecycleHookPayload }[] = [];
    const runner: LifecycleHookRunner = {
      run: async (event, payload) => {
        order?.push("hook");
        seen.push({ event, payload });
        return outcome;
      },
    };
    return { runner, seen };
  }

  it("via libera: la corsa parte con lo stesso corpo di sempre e l'hook riceve il carico completo", async () => {
    const order: string[] = [];
    const hook = hookFake({ ok: true }, order);
    const h = harness({ hooks: hook.runner, projectPathOf: () => "/Users/me/alpha" });
    h.seed();

    await dispatch(h);

    expect(hook.seen).toHaveLength(1);
    expect(hook.seen[0].event).toBe("node-run");
    expect(hook.seen[0].payload).toEqual({
      hook_event_name: "node-run",
      session_id: TASK,
      cwd: "/Users/me/alpha",
      task_id: TASK,
      project_id: PID,
      machine_id: MACHINE,
      machine_name: "Portatile",
      node_base_url: BASE_URL,
      origin_url: "git@github.com:acme/alpha.git",
      git_author_name: "Ada Lovelace",
      git_author_email: "ada@example.test",
    });
    expect(h.calls.filter((c) => c === "create")).toHaveLength(1);
    expect(h.created[0].body).toEqual({
      originTaskId: TASK,
      originUrl: "git@github.com:acme/alpha.git",
      text: "porta a casa la corsia remota",
      description: "con il ramo",
      model: null,
      effort: "medium",
    });
    expect(h.task().status).toBe("in_progress");
    expect(h.task().dispatchState).toBe("working");
  });

  it("veto: nessuna corsa creata, la card torna in coda come un nodo muto e dice perché", async () => {
    const hook = hookFake({ ok: false, reason: "il PC non si sveglia (wol senza risposta)" });
    const h = harness({ hooks: hook.runner });
    h.seed();

    await dispatch(h);

    expect(h.calls).toEqual([]);
    const t = h.task();
    expect(t.status).toBe("todo");
    expect(t.dispatchError).toBe("node_unreachable");
    expect(t.dispatchDeferredUntil).not.toBeNull();
    expect(Date.parse(t.dispatchDeferredUntil!)).toBeGreaterThan(Date.now());
    expect(t.dispatchAttempts).toBe(0);
    expect(h.turns).toEqual([]);
    expect(h.worktrees).toEqual([]);
    const note = h.comments().map((c) => c.content).join("\n");
    expect(note).toContain("il nodo «Portatile» non è pronto: il PC non si sveglia (wol senza risposta)");
    // The slot is free again: the retry is not blocked by a ghost run.
    expect(h.dispatcher.busyIds()).not.toContain(TASK);
  });

  it("no git identity on this checkout: the card is parked and never reaches the node (LAND-13)", async () => {
    const hook = hookFake({ ok: true });
    const h = harness({ hooks: hook.runner, gitIdentityOf: async () => null });
    h.seed();

    await dispatch(h);

    expect(hook.seen).toHaveLength(0);
    expect(h.calls).toEqual([]);
    const t = h.task();
    expect(t.status).toBe("backlog");
    expect(t.dispatchState).toBe("blocked");
    const note = h.comments().map((c) => c.content).join("\n");
    expect(note).toContain("non ha un'identità git");
  });

  it("no git identity but a lane that signs its own branch (Claude cloud): the gate lets the card through", async () => {
    const hook = hookFake({ ok: true });
    const h = harness({ hooks: hook.runner, gitIdentityOf: async () => null, skipsGitIdentity: () => true });
    h.seed();

    await dispatch(h);

    expect(hook.seen).toHaveLength(1);
    expect(h.task().dispatchState).not.toBe("blocked");
  });

  it("two vetoes in a row open the wake breaker: the node stops being a sleeping target", async () => {
    // 2026-11-10: the PC stuck at the login screen got 17 cards in half an hour.
    wakeBreaker.success(MACHINE);
    const hook = hookFake({ ok: false, reason: "il PC non si sveglia" });
    for (let i = 0; i < 2; i++) {
      const h = harness({ hooks: hook.runner });
      h.seed();
      await dispatch(h);
    }
    expect(wakeBreaker.isOpen(MACHINE)).toBe(true);
    wakeBreaker.success(MACHINE);
  });

  it("breaker open: the hook does not run and the card waits until the breaker closes", async () => {
    // 12-14/11: the note said "no more cards until 01:32" and the card came back 5 minutes later, 542 times.
    wakeBreaker.success(MACHINE);
    wakeBreaker.failure(MACHINE);
    wakeBreaker.failure(MACHINE);
    const until = wakeBreaker.openUntil(MACHINE)!;
    try {
      const hook = hookFake({ ok: true });
      const h = harness({ hooks: hook.runner });
      h.seed();
      await dispatch(h);
      expect(hook.seen).toHaveLength(0);
      expect(h.calls).toEqual([]);
      const t = h.task();
      expect(t.status).toBe("todo");
      expect(Date.parse(t.dispatchDeferredUntil!)).toBeGreaterThanOrEqual(until - 60_000);
    } finally { wakeBreaker.success(MACHINE); }
  });

  it("breaker already open, card the overflow put there: it leaves the node at once, no hook and no deferral (21/11)", async () => {
    for (const breaker of [wakeBreaker, hangBreaker]) {
      breaker.failure(MACHINE);
      breaker.failure(MACHINE);
      const hook = hookFake({ ok: true });
      const h = harness({ hooks: hook.runner });
      h.seed();
      h.db.run("UPDATE tasks SET overflowed_at = ? WHERE id = ?", [new Date().toISOString(), TASK]);
      await dispatch(h);
      expect(hook.seen).toHaveLength(0);
      expect(h.task()).toMatchObject({ status: "todo", machineId: null, dispatchDeferredUntil: null });
      breaker.success(MACHINE);
    }
  });

  it("the veto that opens the breaker defers the card until it closes, not the fixed 5 minutes", async () => {
    wakeBreaker.success(MACHINE);
    wakeBreaker.failure(MACHINE);
    try {
      const hook = hookFake({ ok: false, reason: "il nodo non si accende" });
      const h = harness({ hooks: hook.runner });
      h.seed();
      await dispatch(h);
      expect(hook.seen).toHaveLength(1);
      expect(wakeBreaker.isOpen(MACHINE)).toBe(true);
      expect(Date.parse(h.task().dispatchDeferredUntil!) - Date.now()).toBeGreaterThan(10 * 60_000);
    } finally { wakeBreaker.success(MACHINE); }
  });

  describe("LOSSLESS-04: il freno cede alla prova di vita (card 6fe6b6a6)", () => {
    // 28/11: the node-prep veto (winwake failed, tunnel alive) opened the breaker on a PC that was awake.
    afterEach(() => { wakeBreaker.useLiveness(null); });

    it("veto con il battito del nodo fresco: non è un fallimento d'accensione (freno d'accensione intatto), conta come rifiuto di un nodo vivo, e la card si rinvia di 5 minuti con la ragione dell'hook", async () => {
      wakeBreaker.success(MACHINE);
      hangBreaker.success(MACHINE);
      wakeBreaker.useLiveness(() => Date.now() - 5_000);
      const hook = hookFake({ ok: false, reason: "winwake fallito, il tunnel risponde" });
      const h = harness({ hooks: hook.runner });
      h.seed();
      await dispatch(h);
      // No WAKE failure: a second one would have to open the wake breaker, and the first one never counted.
      expect(wakeBreaker.isOpen(MACHINE)).toBe(false);
      wakeBreaker.useLiveness(null);
      wakeBreaker.failure(MACHINE);
      expect(wakeBreaker.isOpen(MACHINE), "the veto left the wake count at zero: one failure does not open it").toBe(false);
      wakeBreaker.success(MACHINE);
      // ONE hang failure: below the threshold, the node is not blocked yet.
      expect(nodeBlocked(MACHINE)).toBe(false);
      hangBreaker.failure(MACHINE);
      expect(hangBreaker.isOpen(MACHINE), "the veto counted exactly one hang failure: one more opens it").toBe(true);
      const t = h.task();
      expect(t.status).toBe("todo");
      expect(t.dispatchError).toBe("node_unreachable");
      const wait = Date.parse(t.dispatchDeferredUntil!) - Date.now();
      expect(wait).toBeGreaterThan(4 * 60_000);
      expect(wait).toBeLessThan(6 * 60_000);
      expect(h.comments().map((c) => c.content).join("\n")).toContain("winwake fallito, il tunnel risponde");
    });

    it("veto con il battito fresco su una card di overflow, due volte di fila: al secondo la card lascia la macchina e il nodo risulta bloccato", async () => {
      wakeBreaker.success(MACHINE);
      hangBreaker.success(MACHINE);
      wakeBreaker.useLiveness(() => Date.now() - 5_000);
      const hook = hookFake({ ok: false, reason: "scp fallito" });
      const run = async (): Promise<ReturnType<typeof harness>> => {
        const h = harness({ hooks: hook.runner });
        h.seed();
        h.db.run("UPDATE tasks SET overflowed_at = ? WHERE id = ?", [new Date().toISOString(), TASK]);
        await dispatch(h);
        return h;
      };
      const first = await run();
      expect(first.task().machineId, "one veto: the card waits on its node").not.toBeNull();
      expect(nodeBlocked(MACHINE)).toBe(false);
      const second = await run();
      expect(second.task()).toMatchObject({ status: "todo", machineId: null, dispatchDeferredUntil: null });
      expect(nodeBlocked(MACHINE)).toBe(true);
      expect(wakeBreaker.isOpen(MACHINE), "the wake breaker was never touched").toBe(false);
    });

    it("veto senza battito: conta come prima, e due di fila aprono il freno", async () => {
      wakeBreaker.success(MACHINE);
      wakeBreaker.useLiveness(() => null);
      const hook = hookFake({ ok: false, reason: "il PC non si sveglia" });
      for (let i = 0; i < 2; i++) {
        const h = harness({ hooks: hook.runner });
        h.seed();
        await dispatch(h);
      }
      expect(wakeBreaker.isOpen(MACHINE)).toBe(true);
    });

    it("freno aperto da due fallimenti, poi un battito fresco: la card va al PC al giro dopo (l'hook gira e la corsa nasce)", async () => {
      wakeBreaker.success(MACHINE);
      wakeBreaker.failure(MACHINE);
      wakeBreaker.failure(MACHINE);
      expect(wakeBreaker.isOpen(MACHINE)).toBe(true);
      wakeBreaker.useLiveness(() => Date.now() + 1_000);
      const hook = hookFake({ ok: true });
      const h = harness({ hooks: hook.runner });
      h.seed();
      await dispatch(h);
      expect(hook.seen).toHaveLength(1);
      expect(h.calls.filter((c) => c === "create")).toHaveLength(1);
      expect(h.task().dispatchState).toBe("working");
    });
  });

  it("l'hook gira prima di ogni chiamata al nodo, anche la cancellazione della corsa vecchia", async () => {
    // A PC that sleeps cannot answer the cancel either: the hook that wakes it
    // has to come first, then the cancel of the buried run, then the new run.
    const trace: string[] = [];
    let runs = 0;
    let buried = false;
    const hook = hookFake({ ok: true }, trace);
    const h = harness({
      hooks: hook.runner,
      createRun: async () => { trace.push("create"); runs += 1; return { runId: `run-${runs}` }; },
      cancelRun: async (runId) => { trace.push(`cancel:${runId}`); },
      readRun: (runId) =>
        runId === "run-1" && !buried
          ? Promise.reject(Object.assign(new Error("giu"), { reason: "unreachable" }))
          : Promise.resolve(report()),
    });
    h.seed();
    await dispatch(h);
    await poll(h, NODE_DEAD_POLLS);
    buried = true;

    expect(trace).toEqual(["hook", "create", "hook", "cancel:run-1", "create"]);
  });

  it("la corsa vecchia che il nodo non ha più (404) non è un errore da scrivere; un rifiuto vero sì", async () => {
    // 25/11: every re-dispatch of a buried run logged a NodeError stack for a run the node had already dropped.
    for (const [failure, logged] of [
      [new NodeError("not_found", "cancel run answered 404: run not found", 404), false],
      [new Error("offline"), true],
    ] as const) {
      // The dead polls of the previous round open the node's breakers, as in beforeEach.
      wakeBreaker.success(MACHINE);
      hangBreaker.success(MACHINE);
      const logs: string[] = [];
      const cancelled: string[] = [];
      let runs = 0;
      let buried = false;
      const h = harness({
        createRun: async () => { runs += 1; return { runId: `run-${runs}` }; },
        cancelRun: async (runId) => { cancelled.push(runId); throw failure; },
        readRun: (runId) =>
          runId === "run-1" && !buried
            ? Promise.reject(Object.assign(new Error("giu"), { reason: "unreachable" }))
            : Promise.resolve(report()),
      }, { log: (msg) => { logs.push(msg); } });
      h.seed();
      await dispatch(h);
      await poll(h, NODE_DEAD_POLLS);
      buried = true;

      expect(cancelled).toEqual(["run-1"]);
      expect(runs).toBe(2);
      expect(logs.some((m) => m.includes("non si è cancellata"))).toBe(logged);
    }
  });

  it("hooks.json con uno script che esce non zero: il motivo sullo stderr arriva sulla card", async () => {
    const dir = mkdtempSync(join(tmpdir(), "node-run-hook-"));
    try {
      const file = join(dir, "hooks.json");
      writeFileSync(file, JSON.stringify({
        hooks: [{ event: "node-run", cmd: "cat >/dev/null; echo 'bundle non inviato' >&2; exit 3", timeoutMs: 5000 }],
      }));
      const h = harness({ hooks: createLifecycleHooks({ file, log: () => {} }) });
      h.seed();

      await dispatch(h);
      // The real command runs in a child process: give it a moment to answer.
      for (let i = 0; i < 100 && h.task().status !== "todo"; i++) await new Promise((r) => setTimeout(r, 20));
      await flush();

      expect(h.calls).toEqual([]);
      expect(h.task().status).toBe("todo");
      expect(h.comments().map((c) => c.content).join("\n")).toContain("bundle non inviato");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("nessun hooks.json: la card parte esattamente come prima", async () => {
    const dir = mkdtempSync(join(tmpdir(), "node-run-nohooks-"));
    const previous = process.env.TOPICS_HOME;
    process.env.TOPICS_HOME = dir;
    try {
      // No `hooks` injected: the lane falls back to the shared runner, which reads the (absent) file.
      const h = harness();
      h.seed();

      await dispatch(h);

      expect(h.calls.filter((c) => c === "create")).toHaveLength(1);
      expect(h.task().status).toBe("in_progress");
      expect(h.task().dispatchState).toBe("working");
    } finally {
      if (previous === undefined) delete process.env.TOPICS_HOME; else process.env.TOPICS_HOME = previous;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
