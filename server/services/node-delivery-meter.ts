/**
 * A DELIVERY PLANTED FROM ANOTHER MACHINE GETS ITS BAR TOO.
 *
 * The node lane (`task-dispatcher-remote-node.ts`) plants the branch of a run
 * that finished on the PC and moves the card to review. It never ran the
 * board's bar: the checks gate wants a worktree, and a planted branch has none
 * (measured 08/11: 46 PC deliveries on this board since 20/10, 0 green, 45 with
 * no bar at all, against 19 green of 21 local ones). So every one of them waited
 * for a person, whatever it touched.
 *
 * Here the bar is measured on a throwaway checkout of the planted branch and
 * the card is then offered to the automatic land (`auto-land.ts`).
 *
 * A LOCAL COMMAND (typecheck, unit tests) runs here too, not just the CI
 * rows: the checkout installs its dependencies before any gate runs
 * (`node-check-worktree.ts`), so a red on it means "the code is wrong", not
 * "nothing is installed" — the hole a local-only board used to fall through
 * forever (card dcdee50e, 26/11: a board with even one local row never got
 * measured, so a node delivery on it never landed). The swap brake
 * (`checks-gate.ts`'s `InterruptReason`) already covers every row the same
 * way, CI or local, so nothing extra is needed for it.
 */
import { existsSync } from "node:fs";
import type { ReviewCheck } from "../../shared/board";
import type { ChecksLeg } from "./checks-gate";

/** A throwaway worktree on the planted branch. */
export interface NodeDeliveryCheckout {
  cwd: string;
  /** The commit the checkout is on RIGHT NOW (the realign moves it). */
  head(): Promise<string | null>;
  /**
   * Move this SAME detached checkout onto another commit, in place: cheap (no
   * new worktree, no dependency reinstall), unlike opening a fresh one. Used
   * right after a pre-review realign moved the real branch elsewhere (a
   * separate worktree `taskAutoMerge.realign` makes for a node delivery,
   * since this checkout is detached and not the branch itself). Without it
   * the check keeps measuring the commit this checkout had BEFORE that merge, and
   * `checksCommit` never catches up with `deliveryCommit` again. `false` = the
   * move failed; the caller keeps measuring whatever this checkout already has.
   */
  reattach?(commit: string): Promise<boolean>;
  release(): Promise<void>;
}

/** What a caller of the measure before review may hear back while it runs. */
export interface MeasureBeforeReviewOpts {
  /** The measure got its slot and starts working now (it may have waited in the queue for it). */
  onSlot?: () => void;
  /** Longest wait for a measure of the same card already running: past it the answer is undefined (not measured). */
  waitCeilingMs?: number;
}

interface NodeDeliveryMeterDeps {
  readTask(taskId: string): { status: string; projectId: string; deliveryBranch: string | null; deliveryCommit: string | null } | undefined;
  declaredChecks(projectId: string): readonly ReviewCheck[];
  checkout?: (taskId: string) => Promise<NodeDeliveryCheckout | null>;
  /** The router's own gate, pointed at the throwaway checkout. */
  runGate(
    taskId: string,
    projectId: string,
    legMs: number,
    checkout: (target?: string) => Promise<{ cwd: string; commit: string | null } | null>,
  ): Promise<ChecksLeg>;
  /** Ends the gate's live run of this card (a queued one never starts); resolves when it is over, so its checkout can go. */
  cancelGate?: (taskId: string) => Promise<void>;
  /** Snapshot the delivery again: the realign moved the tip and the labels follow it. */
  recapture(taskId: string): Promise<unknown>;
  tryLand(projectId: string, taskId: string): Promise<unknown>;
  /** A service comment on the card: the reason a card in review with no verdict does not have one running either. */
  note?: (taskId: string, text: string) => void;
  /**
   * What the agent must read when the measure just taken is red and the red is its own (null = green, unknown, or a
   * red inherited from main). Used by the measure BEFORE review.
   */
  redComment?: (taskId: string) => Promise<string | null>;
  log?: (line: string) => void;
  legMs?: number;
  /** Legs before giving up on a round that never settles. */
  maxLegs?: number;
  /** Checkouts measured at once (default 3): a leg that only waits for CI holds no CPU. */
  maxParallel?: number;
  /** Seam for the test: whether a path is on disk right now. */
  existsSync?: (path: string) => boolean;
}

/** Being delivered: with its agent, or in front of a reviewer. Anywhere else nobody waits for the verdict. */
const inDelivery = (task: { status: string } | undefined): boolean => task?.status === "in_progress" || task?.status === "review";

/**
 * Legs in a row a card must be seen out of delivery before its measure is dropped. Two, not one: a card put
 * back to work within a leg (a move undone, a re-dispatch on the same commit) keeps the measure it has.
 */
const AWAY_LEGS = 2;

/** A measure waiting for its slot: whoever asks for the same card meanwhile joins it. */
interface QueuedMeasure {
  kind: "review" | "beforeReview";
  done: Promise<string | null | undefined>;
  onSlot: Array<() => void>;
}

export function createNodeDeliveryMeter(deps: NodeDeliveryMeterDeps) {
  const log = deps.log ?? (() => undefined);
  const note = deps.note ?? (() => undefined);
  const legMs = deps.legMs ?? 60_000;
  const maxLegs = deps.maxLegs ?? 80;
  const exists = deps.existsSync ?? existsSync;
  /** Cards holding one of the `maxParallel` slots right now: only these are "measuring". */
  const measuring = new Set<string>();
  /** The outcome of the measure each card holds a slot for: a later request waits for it instead of skipping. */
  const running = new Map<string, Promise<unknown>>();
  /**
   * Cards waiting for a slot. Kept apart from `measuring` (card 4f51fb05, 19/12): a measure that only waits in
   * the queue used to count as running, so a second request for the card left mute and the periodic sweep
   * skipped it, and a node delivery could stay with checks_state NULL. A request for a card already queued
   * joins the first one and says so on the card.
   */
  const queued = new Map<string, QueuedMeasure>();
  // A few throwaway checkouts at a time, whichever card they are for. The CPU is
  // already capped by the checks gate's lane, which a leg waiting only for CI
  // gives back, so a card stuck behind GitHub's queue must not hold the others.
  const maxParallel = Math.max(1, deps.maxParallel ?? 3);
  let active = 0;
  const waiters: Array<() => void> = [];
  async function acquire(): Promise<void> {
    if (active < maxParallel) { active += 1; return; }
    await new Promise<void>((resolve) => waiters.push(resolve));
  }
  function releaseSlot(): void {
    const next = waiters.shift();
    if (next) next(); else active -= 1;
  }

  /** Every exit that leaves the card with checks_state NULL and no round running says why, on the log AND the card. */
  function giveUp(taskId: string, reason: string): void {
    const line = `[node-meter] ${taskId.slice(0, 8)}: ${reason}`;
    log(line);
    note(taskId, reason);
  }

  /**
   * The `at` callback of a gate leg: moves the checkout onto the realigned commit when the leg asks for one
   * (both the before-review and the after-review measure must run the bar on the tree that gets delivered),
   * and reports where it stands. Noted once per target commit: a stuck reattach repeats every leg.
   */
  function reattachingAt(taskId: string, getLease: () => NodeDeliveryCheckout) {
    let failNoted: string | null = null;
    return async (target?: string) => {
      const lease = getLease();
      if (target && lease.reattach) {
        const moved = await lease.reattach(target).catch(() => false);
        if (!moved && failNoted !== target) {
          failNoted = target;
          const line = `non riportato sul commit riallineato ${target.slice(0, 8)}, resto su quello che avevo`;
          log(`[node-meter] ${taskId.slice(0, 8)}: ${line}`);
          note(taskId, line);
        }
      }
      return { cwd: lease.cwd, commit: await lease.head() };
    };
  }

  /** One leg of the gate: true when it ran out of time and another leg must go on. */
  async function legPending(taskId: string, projectId: string, at: () => Promise<{ cwd: string; commit: string | null }>): Promise<boolean> {
    const out = await deps.runGate(taskId, projectId, legMs, at);
    return !!out && "pending" in out;
  }

  /**
   * Asked after every pending leg: true once the card has left its delivery, with its run already ended. The
   * slot is then free for the next card (23/12/2026, card b1e75300: back in todo, it kept one of the three for
   * its whole measure). The run ends BEFORE the caller releases the checkout, or a queued one would start later
   * on a folder that is gone, or that another card has taken over.
   */
  function abandonment(taskId: string): () => Promise<boolean> {
    let away = 0;
    return async () => {
      away = inDelivery(deps.readTask(taskId)) ? 0 : away + 1;
      if (away < AWAY_LEGS) return false;
      log(`[node-meter] ${taskId.slice(0, 8)}: card no longer in delivery, measure dropped and slot freed`);
      await deps.cancelGate?.(taskId);
      return true;
    };
  }

  const KIND_LABEL: Record<QueuedMeasure["kind"], string> = { review: "in review", beforeReview: "prima della review" };

  /**
   * Runs `body` once the card holds one of the `maxParallel` slots. While it waits the card is `queued`, not
   * `measuring`. A request of the same kind for a card already queued joins the first one (same answer, its
   * `onSlot` fires with the first's) and leaves a note on the card; one of the other kind is not measured
   * (undefined) and the card says why. The card is read again by `body` once the slot is taken: the queue can
   * last long and the delivered commit can move meanwhile.
   */
  function inSlot(
    taskId: string,
    kind: QueuedMeasure["kind"],
    onSlot: (() => void) | undefined,
    body: () => Promise<string | null | undefined>,
  ): Promise<string | null | undefined> {
    const waiting = queued.get(taskId);
    if (waiting) {
      if (waiting.kind === kind) {
        if (onSlot) waiting.onSlot.push(onSlot);
        const line = `misura ${KIND_LABEL[kind]} già in coda per un posto: questa richiesta si unisce a quella, nessuna seconda misura`;
        log(`[node-meter] ${taskId.slice(0, 8)}: ${line}`);
        note(taskId, line);
        return waiting.done;
      }
      const line = `misura ${KIND_LABEL[waiting.kind]} già in coda per un posto: la misura ${KIND_LABEL[kind]} non parte, conclude quella`;
      log(`[node-meter] ${taskId.slice(0, 8)}: ${line}`);
      note(taskId, line);
      return Promise.resolve(undefined);
    }
    const entry: QueuedMeasure = { kind, onSlot: onSlot ? [onSlot] : [], done: Promise.resolve(undefined) };
    entry.done = (async () => {
      await acquire();
      queued.delete(taskId);
      measuring.add(taskId);
      try {
        for (const fire of entry.onSlot) fire();
        const out = body();
        running.set(taskId, out.catch(() => undefined));
        return await out;
      } finally {
        running.delete(taskId);
        measuring.delete(taskId);
        releaseSlot();
      }
    })();
    // Set after the first `await acquire()` above has yielded: the delete that follows it runs later.
    queued.set(taskId, entry);
    return entry.done;
  }

  /**
   * `beforeReview`: the same bar, measured while the card is still with its agent. The delivery commit is recaptured but nothing is offered
   * to the land; the answer is the red the agent has to read (null = go on to review).
   * `onSlot` fires once the measure holds one of the `maxParallel` slots: a caller's wall-clock ceiling starts there,
   * never while the card only waits in the queue (18/12: 20+ deliveries resumed at one boot, the ones queued behind
   * the first three ran out their 90 minutes waiting and were never measured).
   */
  async function measureBeforeReview(taskId: string, opts?: MeasureBeforeReviewOpts): Promise<string | null | undefined> {
    // A measure of this card is running: the delivery waits for its end and then measures its own commit,
    // it never enters review unmeasured (19/12: three deliveries went in that way).
    const deadline = opts?.waitCeilingMs === undefined ? undefined : Date.now() + opts.waitCeilingMs;
    while (measuring.has(taskId)) {
      log(`[node-meter] ${taskId.slice(0, 8)}: misura già in corso, la consegna ne aspetta l'esito`);
      const left = deadline === undefined ? undefined : deadline - Date.now();
      if (left !== undefined && left <= 0) return undefined;
      // A hung checkout never ends the running measure: the wait has its own ceiling.
      let timer: ReturnType<typeof setTimeout> | undefined;
      const ended = (running.get(taskId) ?? Promise.resolve()).then(() => true);
      const expired = left === undefined ? new Promise<boolean>(() => undefined) : new Promise<boolean>((r) => { timer = setTimeout(() => r(false), left); });
      const inTime = await Promise.race([ended, expired]);
      if (timer) clearTimeout(timer);
      if (!inTime) return undefined;
      if (measuring.has(taskId) && !running.has(taskId)) await new Promise((r) => setTimeout(r, 10));
    }
    const first = deps.readTask(taskId);
    if (!first || !first.deliveryBranch || !first.deliveryCommit || !deps.redComment) return null;
    if (!deps.declaredChecks(first.projectId).length || !deps.checkout) return null;
    const checkout = deps.checkout;
    const redComment = deps.redComment;
    return inSlot(taskId, "beforeReview", opts?.onSlot, async () => {
      try {
        const task = deps.readTask(taskId);
        if (!task || !task.deliveryBranch || !task.deliveryCommit) return null;
        // It left its delivery while it queued for the slot: no checkout, no run.
        if (!inDelivery(task)) return undefined;
        const lease = await checkout(taskId);
        if (!lease) return null;
        try {
          const at = reattachingAt(taskId, () => lease);
          const abandoned = abandonment(taskId);
          for (let leg = 0; leg < maxLegs; leg++) {
            if (!(await legPending(taskId, task.projectId, at))) break;
            if (await abandoned()) return undefined;
          }
        } finally { await lease.release().catch(() => undefined); }
        await deps.recapture(taskId);
        return await redComment(taskId);
      } catch (err) {
        giveUp(taskId, `misura prima della review fallita: ${err instanceof Error ? err.message : String(err)}`);
        return null;
      }
    });
  }

  async function measure(taskId: string): Promise<void> {
    if (measuring.has(taskId)) {
      log(`[node-meter] ${taskId.slice(0, 8)}: misura già in corso, nessuna seconda`);
      return;
    }
    const first = deps.readTask(taskId);
    if (!first || first.status !== "review" || !first.deliveryBranch || !first.deliveryCommit) return;
    if (!deps.declaredChecks(first.projectId).length) return;
    const checkout = deps.checkout;
    if (!checkout) { giveUp(taskId, "nessun checkout disponibile su questo server per misurare una consegna di nodo"); return; }
    await inSlot(taskId, "review", undefined, async () => {
      try {
        // Read again: the card may have left review, or moved its commit, while it waited for the slot.
        const task = deps.readTask(taskId);
        if (!task || task.status !== "review" || !task.deliveryBranch || !task.deliveryCommit) return undefined;
        let lease = await checkout(taskId);
        if (!lease) { giveUp(taskId, "nessun checkout su cui misurare"); return undefined; }
        try {
          const at = reattachingAt(taskId, () => lease!);
          const abandoned = abandonment(taskId);
          for (let leg = 0; leg < maxLegs; leg++) {
            // The cwd can be gone under the measure (a process before tore the
            // checkout down before releasing its own lease): launching a command
            // on a folder that is not there measures nothing, it only writes a
            // `spawnError`. Redo the checkout on the same delivered commit
            // instead, with no command ever launched on the void.
            if (!exists(lease.cwd)) {
              log(`[node-meter] ${taskId.slice(0, 8)}: checkout sparito, lo rifaccio`);
              const fresh = await checkout(taskId).catch(() => null);
              if (!fresh) { giveUp(taskId, "non misurato: checkout sparito"); return undefined; }
              lease = fresh;
              continue;
            }
            if (!(await legPending(taskId, task.projectId, at))) break;
            if (await abandoned()) return undefined;
          }
        } finally {
          await lease.release().catch(() => undefined);
        }
        await deps.recapture(taskId);
        await deps.tryLand(task.projectId, taskId);
      } catch (err) {
        giveUp(taskId, `misura fallita: ${err instanceof Error ? err.message : String(err)}`);
      }
      return undefined;
    });
  }

  return {
    measure,
    measureBeforeReview,
    /** True only while the card holds a slot: a measure waiting in the queue is not running. */
    isMeasuring: (taskId: string) => measuring.has(taskId),
    /** True while the card waits for a slot: it will be measured when one frees up. */
    isQueued: (taskId: string) => queued.has(taskId),
  };
}
