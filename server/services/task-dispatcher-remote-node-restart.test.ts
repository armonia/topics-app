/**
 * THE RESTART OF THE SERVER, for a card that was running on a NODE.
 *
 * A run open on a node is not memory-only any more (13/11): the run id lives on
 * `tasks.node_run_id`, the node's address and token live in `machines`. A restart has
 * everything it needs to ask the node instead of cancelling and re-dispatching over a run
 * that may be minutes from a commit - a card lost 257 files and a clean typecheck to this
 * three times in one morning (22/11, card 4a1a6d3d).
 *
 * So the whole question of this file is: WHEN is a reattach wrong? A run the node no longer
 * has, one it closed, one whose card was archived over there, one whose delivery this card
 * already refused, an authorization that is gone, a node that never answers, and a relaunch
 * that happened while we were asking. Every one of those goes back to the queue, which is
 * exactly what main did for all of them.
 *
 * Its own file, on the lane's shared bench (`task-dispatcher-remote-node-test-support.ts`):
 * the lane's main test file was at its size ceiling.
 *
 * No network and no sleeps: the node is a fake, the clock is a variable, and every poll is
 * one `reconcile` call driven by hand.
 *
 * @covers KANBAN-76
 * @covers KANBAN-77
 * @covers KANBAN-137
 */
import { describe, it, expect } from "bun:test";
import { MIRROR_CANCEL_TIMEOUT_MS, NODE_REATTACH_PATIENCE_MS } from "./task-dispatcher-remote-node";
import { createDeliveryCapture, type DeliveryCapture, type DeliveryRef } from "./task-delivery-capture";
import { NodeError, type NodeRunReport } from "./node-client";
import { PID, TASK, report, delegatedPolicy, harness, flush, dispatch } from "./task-dispatcher-remote-node-test-support";

const RESTART_NOTE = "Il server è ripartito"; // allow-italian: the note the card really carries

describe("una corsa sul nodo sopravvive al riavvio del server", () => {
  const BRANCH = "topics/corsa-dopo-il-riavvio";

  function restartHarness(phase: { current: "running" | "unknown" | "review" }, extra: Partial<Parameters<typeof harness>[1]> = {}) {
    let capture: DeliveryCapture | null = null;
    const h = harness({
      bundle: new Uint8Array([1, 2, 3]),
      planted: { planted: true, commit: "c0ffeec0ffee", commitCount: 1, reason: null },
      readRun: () => {
        if (phase.current === "unknown") {
          return Promise.reject(new NodeError("not_found", "read run: 404", 404));
        }
        if (phase.current === "review") {
          return Promise.resolve(report({
            status: "review", deliveryBranch: BRANCH, deliveryCommit: "deadbeefdeadbeef", baseSha: "abcdef0123456789",
          }));
        }
        return Promise.resolve(report({ status: "in_progress" }));
      },
    }, {
      captureDelivery: (id) => (capture ? capture(id) : Promise.resolve(false)),
      measureDelivery: async () => {},
      ...extra,
    });
    capture = createDeliveryCapture({
      svc: h.svc,
      taskDeliveryRef: async (): Promise<DeliveryRef> => ({ branch: BRANCH, commit: "c0ffeec0ffee", repoPath: "/tmp/alpha" }),
      taskCheckoutRef: async () => null,
      ownCommitFiles: async () => { throw new Error("no worktree to read"); },
      ownBranchFiles: async () => [],
    });
    return h;
  }

  it("il nodo risponde ancora running: lo slot si riaggancia, resta in_progress, nessun nuovo create né cancel — e a review atterra come sempre", async () => {
    const phase: { current: "running" | "unknown" | "review" } = { current: "running" };
    const h = restartHarness(phase);
    h.seed();
    await dispatch(h);
    expect(h.task().status).toBe("in_progress");
    expect(h.calls.filter((c) => c === "create")).toHaveLength(1);

    // The restart: same db, same node, a brand-new dispatcher - `inFlight` is empty.
    const afterRestart = h.restart();
    await afterRestart.reconcile({ reason: "boot" });
    await flush();

    expect(h.task().status).toBe("in_progress");
    expect(h.comments().some((c) => c.content.includes(RESTART_NOTE))).toBe(false);
    expect(h.calls.filter((c) => c === "create")).toHaveLength(1); // no new run
    expect(h.calls.some((c) => c.startsWith("cancel"))).toBe(false); // no cancel of a live run

    phase.current = "review";
    await afterRestart.reconcile({ reason: "poll" });
    await flush();

    expect(h.task().status).toBe("review");
    expect(h.calls.filter((c) => c === "create")).toHaveLength(1);
  });

  // 05/12: e8ca17e0 and 575c375d were delivered and planted here, the gate was measuring them,
  // the server restarted, and the node redid both from scratch over work already planted.
  it("consegna già piantata e in misura al riavvio: la misura riprende, nessuna corsa nuova, e arriva in review", async () => {
    const phase: { current: "running" | "unknown" | "review" } = { current: "running" };
    let measures = 0;
    const h = restartHarness(phase, {
      // The first process never gets its verdict (the restart cuts it); the next one measures green.
      measureBeforeReview: () => (++measures === 1 ? new Promise<string | null>(() => {}) : Promise.resolve(null)),
    });
    h.seed();
    await dispatch(h);
    phase.current = "review";
    await h.dispatcher.reconcile({ reason: "poll" });
    await flush();
    expect(measures).toBe(1);
    expect(h.task().status).toBe("in_progress"); // measuring before review

    const afterRestart = h.restart();
    await afterRestart.reconcile({ reason: "boot" });
    await flush(40);

    expect(measures).toBe(2);
    expect(h.task().status).toBe("review");
    expect(h.comments().some((c) => c.content.includes(RESTART_NOTE))).toBe(false);
    expect(h.calls.filter((c) => c === "create")).toHaveLength(1); // the node's work is not redone
    expect(h.calls.some((c) => c.startsWith("cancel"))).toBe(false);
  });

  // 12/12: a push slower than the old 30 s ceiling parked two cards whose branch reached origin a minute later.
  it("un push più lento del tetto ma riuscito non parcheggia la card: arriva in review", async () => {
    const phase: { current: "running" | "unknown" | "review" } = { current: "running" };
    const h = restartHarness(phase, {
      publishBeforeReviewCeilingMs: 40,
      publishBeforeReview: () => new Promise<string | null>((resolve) => setTimeout(() => resolve(null), 120)), // after the ceiling
    });
    h.seed();
    await dispatch(h);
    phase.current = "review";
    await h.dispatcher.reconcile({ reason: "poll" });
    await flush(40);
    await new Promise((r) => setTimeout(r, 250));
    await flush(40);
    expect(h.task().status).toBe("review");
  });

  it("un push che non finisce entro il tetto parcheggia la card con il motivo", async () => {
    const phase: { current: "running" | "unknown" | "review" } = { current: "running" };
    const h = restartHarness(phase, {
      publishBeforeReviewCeilingMs: 20,
      publishBeforeReview: () => new Promise<string | null>((resolve) => setTimeout(() => resolve(null), 3000)),
    });
    h.seed();
    await dispatch(h);
    phase.current = "review";
    await h.dispatcher.reconcile({ reason: "poll" });
    await flush(40);
    await new Promise((r) => setTimeout(r, 300));
    await flush(40);
    expect(h.task().status).not.toBe("review");
    expect(h.comments().some((c) => c.content.includes("took more than"))).toBe(true);
  });

  it("un push che fallisce parcheggia la card col motivo", async () => {
    const phase: { current: "running" | "unknown" | "review" } = { current: "running" };
    const h = restartHarness(phase, {
      publishBeforeReviewCeilingMs: 200,
      publishBeforeReview: () => Promise.resolve("push rejected"),
    });
    h.seed();
    await dispatch(h);
    phase.current = "review";
    await h.dispatcher.reconcile({ reason: "poll" });
    await flush(40);
    expect(h.task().status).not.toBe("review");
    expect(h.comments().some((c) => c.content.includes("push rejected"))).toBe(true);
  });

  it("il nodo dice che la corsa non esiste: la card torna in coda con la nota del riavvio", async () => {
    const phase: { current: "running" | "unknown" | "review" } = { current: "unknown" };
    const h = restartHarness(phase);
    h.seed();
    await dispatch(h);
    expect(h.task().status).toBe("in_progress");

    // No auto-dispatch past this point: the assertion is on the requeue itself,
    // not on whatever the ordinary tick does with a `todo` card right after.
    h.svc.updateBoardSettings(PID, { autoDispatch: false });
    const afterRestart = h.restart();
    await afterRestart.reconcile({ reason: "boot" });
    await flush();

    expect(h.task().status).toBe("todo");
    expect(h.comments().some((c) => c.content.includes(RESTART_NOTE))).toBe(true);
  });

  // The four defects a verifier found running `3fd09f8f` instead of only reading it (22/11).

  // THE THREE CLOSED STATUSES, not just `done`: `backlog` is the node PARKING the run
  // itself (it waits for a human over there and will not move on its own), `stopped` is a
  // cut one. Reattaching to any of them keeps the seat busy forever over a run that will
  // never answer again, where main put the card back in the queue.
  for (const closed of ["done", "backlog", "stopped"]) {
    it(`il nodo dice che la corsa è chiusa (${closed}): non resta agganciata per sempre, torna in coda`, async () => {
      const h = harness({
        bundle: new Uint8Array([1]),
        readRun: () => Promise.resolve(report({ status: closed })),
      });
      h.seed();
      await dispatch(h);
      expect(h.task().status).toBe("in_progress");

      // A 200 for a cancelled, parked or finished run (routes/nodes.ts, the paired GET) must
      // not read as "still open": the mutant that drops the status check reattaches forever.
      h.svc.updateBoardSettings(PID, { autoDispatch: false });
      const afterRestart = h.restart();
      await afterRestart.reconcile({ reason: "boot" });
      await flush();

      expect(h.task().status).toBe("todo");
      expect(h.comments().some((c) => c.content.includes(RESTART_NOTE))).toBe(true);
    });
  }

  // THE CARD ARCHIVED ON THE NODE. The board's DELETE over there archives the subtree and
  // leaves the status where it was, so an archived run still answers `in_progress`: without
  // the `archived` bit the GET now sends, a reattach follows a card nobody will ever move.
  it("il nodo dice che la card della corsa è archiviata: torna in coda, anche se lo status è ancora in_progress", async () => {
    const h = harness({
      bundle: new Uint8Array([1]),
      readRun: () => Promise.resolve(report({ status: "in_progress", archived: true })),
    });
    h.seed();
    await dispatch(h);
    expect(h.task().status).toBe("in_progress");

    h.svc.updateBoardSettings(PID, { autoDispatch: false });
    const afterRestart = h.restart();
    await afterRestart.reconcile({ reason: "boot" });
    await flush();

    expect(h.task().status).toBe("todo");
    expect(h.comments().some((c) => c.content.includes(RESTART_NOTE))).toBe(true);
  });

  it("un rilancio concorrente durante il readRun non sovrascrive lo slot della corsa nuova, e la corsa nuova resta seguita", async () => {
    // The relaunch lands WHILE the stale readRun is still in the air: another path cancels
    // run-1 and starts run-2, the real `cancel + create` of an ordinary dispatch, slot and
    // all. Faking it with `setNodeRun` alone would prove nothing about who polls run-2.
    let relaunch: (() => Promise<void>) | null = null;
    const h = harness({
      bundle: new Uint8Array([1]),
      readRun: async (runId) => {
        if (runId === "run-1" && relaunch) {
          const go = relaunch;
          relaunch = null;
          await go();
        }
        return report({ status: "in_progress" });
      },
    });
    h.seed();
    await dispatch(h);
    expect(h.calls).toEqual(["create"]);

    const afterRestart = h.restart();
    relaunch = async () => {
      h.db.run("UPDATE tasks SET status = 'todo' WHERE id = ?", [TASK]);
      await afterRestart.tick(PID);
      await flush();
    };
    await afterRestart.reconcile({ reason: "boot" });
    await flush();

    expect(h.svc.nodeRunOf(TASK)).toBe("run-2");
    // The slot of run-2 is still held right after the boot, before any poll: a later poll
    // would also read run-2 by adopting the card as an orphan, so it cannot prove this.
    expect(afterRestart.isInFlight(TASK)).toBe(true);
    expect(h.task().status).toBe("in_progress");
    expect(h.calls.filter((c) => c === "read:run-1")).toHaveLength(1);
    expect(h.calls).not.toContain("cancel:run-2");

    // The stale read must not have rebuilt a slot over run-2: the next poll round follows
    // RUN-2 and never asks about run-1 again (the mutant that skips the freshness re-check
    // polls run-1, stranding run-2 on the node with nobody following it).
    await afterRestart.reconcile({ reason: "poll" });
    await flush();
    expect(h.calls.filter((c) => c === "read:run-1")).toHaveLength(1);
    expect(h.calls.filter((c) => c === "read:run-2").length).toBeGreaterThan(0);
  });

  // THE SAME RACE, with the stale read saying the run is CLOSED: the requeue is the branch
  // that does the damage here, because it would take the card away from the relaunch that
  // already owns it - and the next dispatch would cancel run-2 on the way out.
  for (const stale of ["closed", "gone"] as const) {
    it(`la corsa vecchia risponde ${stale === "closed" ? "done" : "404"} mentre la card è già rilanciata: nessuna rimessa in coda, run-2 resta seguita`, async () => {
      let relaunch: (() => Promise<void>) | null = null;
      const h = harness({
        bundle: new Uint8Array([1]),
        readRun: async (runId) => {
          if (runId === "run-1") {
            if (relaunch) {
              const go = relaunch;
              relaunch = null;
              await go();
            }
            if (stale === "gone") throw new NodeError("not_found", "read run: 404", 404);
            return report({ status: "done" });
          }
          return report({ status: "in_progress" });
        },
      });
      h.seed();
      await dispatch(h);

      const afterRestart = h.restart();
      relaunch = async () => {
        h.db.run("UPDATE tasks SET status = 'todo' WHERE id = ?", [TASK]);
        await afterRestart.tick(PID);
        await flush();
      };
      await afterRestart.reconcile({ reason: "boot" });
      await flush();

      expect(afterRestart.isInFlight(TASK)).toBe(true);
      expect(h.task().status).toBe("in_progress");
      expect(h.comments().some((c) => c.content.includes(RESTART_NOTE))).toBe(false);
      expect(h.calls).not.toContain("cancel:run-2");
      expect(h.svc.nodeRunOf(TASK)).toBe("run-2");

      await afterRestart.reconcile({ reason: "poll" });
      await flush();
      expect(h.calls.filter((c) => c === "read:run-2").length).toBeGreaterThan(0);
    });
  }

  it("un commento scritto dal nodo mentre il server era giù viene specchiato una volta sola", async () => {
    const mirrorNote = {
      id: "n-mirror", author: "system", kind: "service",
      content: "Card specchiata da github.com/acme/alpha (task origin-1).", // allow-italian: the node's own note
      createdAt: "2026-11-22T07:00:00.000Z",
    };
    const workComment = {
      id: "n-work", author: "agent", kind: "comment",
      content: "Ho finito, 257 file.", // allow-italian: what the agent on the node wrote
      createdAt: "2026-11-22T07:40:00.000Z",
    };
    const h = harness({
      bundle: new Uint8Array([1]),
      readRun: () => Promise.resolve(report({ status: "in_progress", comments: [mirrorNote, workComment] })),
    });
    h.seed();
    await dispatch(h);

    const afterRestart = h.restart();
    await afterRestart.reconcile({ reason: "boot" });
    await flush();
    // The node's own "mirrored from us" bookkeeping note must not show up here, and the
    // comment the agent wrote while this server was down is not lost (22/11).
    expect(h.comments().some((c) => c.content.startsWith("Card specchiata da"))).toBe(false);
    expect(h.comments().filter((c) => c.content === workComment.content)).toHaveLength(0);

    await afterRestart.reconcile({ reason: "poll" });
    await flush();
    expect(h.comments().filter((c) => c.content === workComment.content)).toHaveLength(1);
    // AND the bookkeeping note is still not here after the poll that brought the work
    // comment home: the mutant that stops seeding `seen` with it mirrors it as a comment.
    expect(h.comments().some((c) => c.content.startsWith("Card specchiata da"))).toBe(false);

    // And a further poll does not mirror the work comment again.
    await afterRestart.reconcile({ reason: "poll" });
    await flush();
    expect(h.comments().filter((c) => c.content === workComment.content)).toHaveLength(1);
    expect(h.comments().some((c) => c.content.startsWith("Card specchiata da"))).toBe(false);
  });

  it("il nodo non risponde mai: il riavvio non resta appeso, la corsa resta della card e torna in coda solo dopo la pazienza", async () => {
    const h = harness({
      bundle: new Uint8Array([1]),
      readRun: () => new Promise<NodeRunReport>(() => {}),
    });
    h.seed();
    await dispatch(h);
    expect(h.task().status).toBe("in_progress");

    h.svc.updateBoardSettings(PID, { autoDispatch: false });
    const afterRestart = h.restart();
    const startedAt = Date.now();
    await afterRestart.reconcile({ reason: "boot" });
    await flush();
    const elapsedMs = Date.now() - startedAt;

    // Bounded by the timeout, not "forever": a sequential boot that reads one orphan at a
    // time must not let a single hung node hold up every other card behind it.
    expect(elapsedMs).toBeLessThan(MIRROR_CANCEL_TIMEOUT_MS + 5_000);
    // Silence is not «gone»: the run is still the card's, nothing cancelled, nothing relaunched.
    expect(h.task().status).toBe("in_progress");
    expect(h.comments().some((c) => c.content.includes(RESTART_NOTE))).toBe(false);
    expect(h.calls.some((c) => c.startsWith("cancel"))).toBe(false);
    expect(h.calls.filter((c) => c === "create")).toHaveLength(1);

    // Past the patience, still silent: now the queue is the honest move.
    h.advance(NODE_REATTACH_PATIENCE_MS);
    await afterRestart.reconcile({ reason: "poll" });
    await flush();
    expect(h.task().status).toBe("todo");
    expect(h.comments().some((c) => c.content.includes(RESTART_NOTE))).toBe(true);
  }, 40_000);

  // 04-05/12: right after every restart the node's road was still coming back («Unable to
  // connect»), the card went back to the queue and its live run was cancelled to start over.
  it("il nodo è irraggiungibile al boot e torna: la corsa si riaggancia, nessun cancel né nuovo create", async () => {
    const road = { up: false };
    const h = harness({
      bundle: new Uint8Array([1]),
      readRun: () => road.up
        ? Promise.resolve(report({ status: "in_progress" }))
        : Promise.reject(new NodeError("unreachable", "read run: Unable to connect", null)),
    });
    h.seed();
    await dispatch(h);
    expect(h.task().status).toBe("in_progress");

    const afterRestart = h.restart();
    await afterRestart.reconcile({ reason: "boot" });
    await flush();
    expect(h.task().status).toBe("in_progress");

    road.up = true;
    await afterRestart.reconcile({ reason: "poll" });
    await flush();
    expect(h.task().status).toBe("in_progress");
    expect(h.comments().some((c) => c.content.includes(RESTART_NOTE))).toBe(false);
    expect(h.calls.some((c) => c.startsWith("cancel"))).toBe(false);
    expect(h.calls.filter((c) => c === "create")).toHaveLength(1);
  });

  // THE ANCHOR GUARD A REBUILT SLOT WOULD WALK PAST. Two shapes of "the node is handing
  // back work this card already has": the delivery it already carries, and the one a review
  // sent back (`prior_commit`). Reattaching to either plants that old branch again after a
  // restart, and only the same-tip bounce stops it.
  for (const anchor of ["delivery_commit", "prior_commit"] as const) {
    it(`il nodo è in review con la consegna già nota (${anchor}): torna in coda, nessun ramo ripiantato`, async () => {
      const KNOWN = "deadbeefdeadbeef";
      const h = harness({
        bundle: new Uint8Array([1, 2, 3]),
        planted: { planted: true, commit: "c0ffeec0ffee", commitCount: 1, reason: null },
        readRun: () => Promise.resolve(report({
          status: "review", deliveryBranch: "topics/consegna-vecchia",
          deliveryCommit: KNOWN, baseSha: "abcdef0123456789",
        })),
      });
      h.seed();
      await dispatch(h);
      expect(h.task().status).toBe("in_progress");
      h.db.run(`UPDATE tasks SET ${anchor} = ? WHERE id = ?`, [KNOWN, TASK]);

      h.svc.updateBoardSettings(PID, { autoDispatch: false });
      const afterRestart = h.restart();
      await afterRestart.reconcile({ reason: "boot" });
      await flush();
      await afterRestart.reconcile({ reason: "poll" });
      await flush();

      expect(h.task().status).toBe("todo");
      expect(h.task().status).not.toBe("review");
      expect(h.plantedWith).toHaveLength(0);
      expect(h.comments().some((c) => c.content.includes(RESTART_NOTE))).toBe(true);
    });
  }

  // THE DELEGATED AUTHORIZATION, the same guard `launchOnNode` puts before a token: one
  // that now names another capability or another machine must not be used to read the run
  // either. The queue sends the card through that launch, which parks it with its own reason.
  it("la capability delegata non è più quella della card: torna in coda e il token non viene usato", async () => {
    let policy = delegatedPolicy();
    const h = harness({}, { delegatedPolicyForTask: () => policy });
    h.seed();
    h.db.run("UPDATE tasks SET delegated_start_capability_id = 'capability-confined' WHERE id = ?", [TASK]);
    await dispatch(h);
    expect(h.task().status).toBe("in_progress");
    expect(h.calls).toEqual(["create"]);

    // The authorization now points at another machine: nothing about it authorizes a read
    // of this run on THIS node any more.
    policy = delegatedPolicy({ machineId: "node-2" });
    h.svc.updateBoardSettings(PID, { autoDispatch: false });
    const afterRestart = h.restart();
    await afterRestart.reconcile({ reason: "boot" });
    await flush();

    expect(h.calls.some((c) => c.startsWith("read:"))).toBe(false);
    expect(h.task().status).toBe("todo");
    expect(h.comments().some((c) => c.content.includes(RESTART_NOTE))).toBe(true);
  });
});

/**
 * A card CUT WHILE ITS LAUNCH WAS STILL ON ITS WAY TO THE NODE.
 *
 * The launch of a card pinned to a node is held only in memory (`launching`) until the node
 * names its run. A restart in that window leaves `in_progress` + chip `starting` and no open
 * run, and `interrupted_at` is written for in-flight turns only, so it is missing or older
 * than the claim. The restart pass used to read that as "dragged there by hand" and left the
 * card for good (seen on the board after the 62be09ff sequence: cut, boot, claim, second cut).
 *
 * @covers LOSSLESS-02
 */
describe("una card tagliata durante il lancio sul nodo non resta ferma dopo il riavvio", () => {
  const LOCAL = "questa-macchina"; // the bench's `localMachineId`
  const never = () => new Promise<never>(() => {});

  /** A bench whose launch stops where the test says: before the slot (origin lookup) or at `createRun`. */
  function stuckLaunch() {
    const mode = { origin: "ok" as "ok" | "hang", create: "ok" as "ok" | "hang" };
    const h = harness({
      bundle: new Uint8Array([1]),
      originUrlOf: () => (mode.origin === "hang" ? never() : Promise.resolve("origin-url")),
      createRun: () => (mode.create === "hang" ? never() : Promise.resolve({ runId: "run-1" })),
    });
    return { h, mode };
  }

  it("claim su nodo e lancio non ancora in corsa: dopo il boot la card torna in coda col tentativo rimborsato, anche senza interrupted_at", async () => {
    const { h, mode } = stuckLaunch();
    mode.origin = "hang";
    h.seed();
    await dispatch(h);
    // The premise: claimed, held only by `launching`, no run, no cut mark.
    expect(h.task().status).toBe("in_progress");
    expect(h.task().dispatchState).toBe("starting");
    expect(h.task().dispatchAttempts).toBe(1);
    expect(h.task().interruptedAt ?? null).toBeNull();
    expect(h.svc.nodeRunIsOpen(TASK)).toBe(false);
    expect(h.dispatcher.nodeLaunchesInFlight().map((r) => r.taskId)).toEqual([TASK]);

    h.svc.updateBoardSettings(PID, { autoDispatch: false });
    const afterRestart = h.restart();
    expect(afterRestart.nodeLaunchesInFlight()).toEqual([]); // the new process has no launch in the air
    await afterRestart.reconcile({ reason: "boot" });
    await flush();

    expect(h.task().status).toBe("todo");
    expect(h.task().dispatchAttempts).toBe(0);
    expect(h.comments().some((c) => c.content.includes(RESTART_NOTE))).toBe(true);
  });

  it("la sequenza di 62be09ff: taglio, boot, nuovo claim, secondo taglio con l'interrupted_at del primo: torna in coda", async () => {
    const { h, mode } = stuckLaunch();
    mode.create = "hang";
    h.seed();
    await dispatch(h);
    // First cut: the launch had a slot (`inFlight`), so the shutdown marked the card.
    expect(h.dispatcher.isInFlight(TASK)).toBe(true);
    h.svc.markInterrupted({ taskIds: [TASK], by: "test" });
    h.svc.updateBoardSettings(PID, { autoDispatch: false });
    const firstBoot = h.restart();
    await firstBoot.reconcile({ reason: "boot" });
    await flush();
    expect(h.task().status).toBe("todo");

    // The claim after the boot is later than the old cut mark, and its launch stops before the slot.
    await Bun.sleep(5);
    mode.create = "ok";
    mode.origin = "hang";
    h.svc.updateBoardSettings(PID, { autoDispatch: true });
    await firstBoot.tick(PID);
    await flush();
    expect(h.task().status).toBe("in_progress");
    expect(h.task().dispatchState).toBe("starting");
    expect(h.task().interruptedAt! < h.task().inProgressAt!).toBe(true); // the mark is the first cut's
    expect(firstBoot.nodeLaunchesInFlight().map((r) => r.taskId)).toEqual([TASK]);

    h.svc.updateBoardSettings(PID, { autoDispatch: false });
    const secondBoot = h.restart();
    await secondBoot.reconcile({ reason: "boot" });
    await flush();

    expect(h.task().status).toBe("todo");
    expect(h.task().dispatchAttempts).toBe(0);
  });

  it("una consegna già piantata e tagliata durante la misura prima della review non torna in coda", async () => {
    const { h } = stuckLaunch();
    h.seed();
    const ts = new Date(h.nowMs()).toISOString();
    const later = new Date(h.nowMs() + 1000).toISOString();
    h.db.run(
      `UPDATE tasks SET status = 'in_progress', in_progress_at = ?, interrupted_at = ?, dispatch_state = 'needs_input',
         node_run_open = 0, delivery_commit = 'c0ffeec0ffee', prior_commit = 'deadbeef' WHERE id = ?`,
      [ts, later, TASK],
    );
    h.svc.updateBoardSettings(PID, { autoDispatch: false });

    const afterRestart = h.restart();
    await afterRestart.reconcile({ reason: "boot" });
    await flush();

    expect(h.task().status).toBe("review");
    expect(h.comments().some((c) => c.content.includes(RESTART_NOTE))).toBe(false);
  });

  it("una card trascinata a mano in In Progress (nessun chip) resta com'è", async () => {
    const { h } = stuckLaunch();
    h.seed();
    const ts = new Date(h.nowMs()).toISOString();
    h.db.run("UPDATE tasks SET status = 'in_progress', in_progress_at = ?, dispatch_state = NULL WHERE id = ?", [ts, TASK]);
    h.svc.updateBoardSettings(PID, { autoDispatch: false });

    const afterRestart = h.restart();
    await afterRestart.reconcile({ reason: "boot" });
    await flush();

    expect(h.task().status).toBe("in_progress");
    expect(h.comments().some((c) => c.content.includes(RESTART_NOTE))).toBe(false);
  });

  it("una card fissata alla macchina locale con chip queued non è di nodo: passa dal ramo locale della ripresa", async () => {
    const { h } = stuckLaunch();
    h.db.run("INSERT INTO machines (id) VALUES (?)", [LOCAL]);
    h.seed();
    const ts = new Date(h.nowMs()).toISOString();
    h.db.run("INSERT OR IGNORE INTO topics (id) VALUES ('topic-live')");
    h.db.run(
      "UPDATE tasks SET status = 'in_progress', in_progress_at = ?, interrupted_at = ?, dispatch_state = 'queued', machine_id = ?, assigned_topic_id = 'topic-live' WHERE id = ?",
      [new Date(h.nowMs() + 1000).toISOString(), ts, LOCAL, TASK],
    );

    const afterRestart = h.restart();
    await afterRestart.reconcile({ reason: "boot" });
    await flush();

    // The local branch resumes the same session; the node branch would requeue it with its own note.
    expect(h.comments().some((c) => c.content.includes("Il server è ripartito mentre questa card girava su un nodo"))).toBe(false); // allow-italian: the note the card really carries
    expect(h.comments().some((c) => c.content.includes("riprendo la stessa sessione"))).toBe(true); // allow-italian: the note the card really carries
    expect(h.task().status).toBe("in_progress");
    expect(h.calls.filter((c) => c === "create" || c.startsWith("cancel"))).toHaveLength(0);
  });

  it("un lancio che questo processo ha in corso non è un orfano al giro da 10 s", async () => {
    const { h, mode } = stuckLaunch();
    mode.origin = "hang";
    h.seed();
    await dispatch(h);
    expect(h.dispatcher.nodeLaunchesInFlight().map((r) => r.taskId)).toEqual([TASK]);
    h.svc.updateBoardSettings(PID, { autoDispatch: false });

    await h.dispatcher.reconcile({ reason: "poll" });
    await flush();

    expect(h.task().status).toBe("in_progress");
    expect(h.task().dispatchState).toBe("starting");
    expect(h.task().dispatchAttempts).toBe(1);
    expect(h.comments().some((c) => c.content.includes(RESTART_NOTE))).toBe(false);
  });

  it("il claim e il lancio non hanno un await in mezzo: appena scritto `starting` la card è già in `launching`", async () => {
    const { h, mode } = stuckLaunch();
    mode.origin = "hang";
    h.seed();
    // A probe queued as a microtask right after the claim runs at the FIRST await after it: if
    // the launch were registered later than that, the probe would see `starting` with no launch.
    const claim = h.svc.claim.bind(h.svc);
    const seen: Array<{ chip: string | null; launching: string[] }> = [];
    h.svc.claim = (args) => {
      const claimed = claim(args);
      if (claimed) {
        queueMicrotask(() => {
          seen.push({ chip: h.task().dispatchState ?? null, launching: h.dispatcher.nodeLaunchesInFlight().map((r) => r.taskId) });
        });
      }
      return claimed;
    };
    await dispatch(h);

    expect(seen).toEqual([{ chip: "starting", launching: [TASK] }]);
  });
});
