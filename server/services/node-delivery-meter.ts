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
import type { DeliveryCi, ReviewWaitStore } from "./node-review-gate";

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
  /**
   * Longest wait that holds no slot: for a measure of the same card already running (past it the answer is
   * undefined, not measured), and, with `beforeSlot`, for GitHub's CI or a free slot.
   */
  waitCeilingMs?: number;
}

interface NodeDeliveryMeterDeps {
  readTask(taskId: string): { status: string; projectId: string; deliveryBranch: string | null; deliveryCommit: string | null; nodeRunId?: string | null } | undefined;
  declaredChecks(projectId: string): readonly ReviewCheck[];
  /**
   * The measure before review of a board with no commands: the pull request CI of the delivery, waited for with
   * no slot. The answer is the one of `redComment`.
   */
  entryCi?: (taskId: string) => Promise<string | null>;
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
  /**
   * The measure before review asks GitHub about the delivered commit before it takes a slot, and keeps the ceiling
   * of that wait on the card (`node-review-gate.ts`). Absent = it queues for a slot straight away.
   */
  beforeSlot?: {
    /**
     * Brings the pictures of the CI run of `commit` onto the card. A green CI lets the card in review with no
     * check run here, so nothing else would do it before the reviewer looks. Best-effort.
     */
    attachEvidence(taskId: string, commit: string): Promise<void>;
    /** `fresh` = ask GitHub about this commit now, not the list shared by the waiting deliveries. */
    ci(taskId: string, opts?: { fresh?: boolean }): Promise<DeliveryCi>;
    wait: ReviewWaitStore;
    /**
     * Pushes the delivered branch to origin. A node sends a bundle, so GitHub lists no run for a commit nobody
     * pushed. Returns the refusal, or null; the conclusion of the landing asks again and acts on it.
     */
    publish?(taskId: string): Promise<string | null>;
    /** How often a CI still running is read again. */
    pollMs?: number;
  };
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

/** The measure left the queue without a slot: its ceiling passed, or CI has an answer now. */
const LEFT = Symbol("left");
type MeasureOutcome = string | null | undefined | typeof LEFT;

/** Marks on the card that the round already got a slot: its ceiling was extended once for the measure. */
const SLOT_MARK = "#slot";
/** A push that has not answered by now is left behind: the CI wait and the queue go on without it. */
const PUBLISH_CEILING_MS = 3 * 60_000;
/** Reads a pushed commit may stay without a listed run before it counts as having no CI. */
const UNLISTED_POLLS = 2;
/** A run appears seconds after the push: those reads do not wait the whole poll. */
const UNLISTED_SETTLE_MS = 60_000;

/**
 * How often each delivery reads a CI still running on its commit again. At one a minute, 60 deliveries
 * waiting spent more than GitHub's 5000 requests an hour.
 */
export const CI_WAIT_POLL_MS = 3 * 60_000;

/** A measure waiting for its slot: whoever asks for the same card meanwhile joins it. */
interface QueuedMeasure {
  kind: "review" | "beforeReview";
  done: Promise<MeasureOutcome>;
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
  /** `false` = `untilMs` passed, or `leave` resolved, while queued: no slot was taken. */
  async function acquire(untilMs?: number, leave?: Promise<void>): Promise<boolean> {
    if (active < maxParallel) { active += 1; return true; }
    return new Promise<boolean>((resolve) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const take = () => { clearTimeout(timer); resolve(true); };
      waiters.push(take);
      const quit = () => {
        const at = waiters.indexOf(take);
        if (at < 0) return;
        waiters.splice(at, 1);
        clearTimeout(timer);
        resolve(false);
      };
      void leave?.then(quit);
      if (untilMs !== undefined) timer = setTimeout(quit, Math.max(0, untilMs - Date.now()));
    });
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
    untilMs?: number,
    leave?: Promise<void>,
  ): Promise<MeasureOutcome> {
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
    entry.done = (async (): Promise<MeasureOutcome> => {
      const got = await acquire(untilMs, leave);
      queued.delete(taskId);
      if (!got) return LEFT;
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

  const roundKey = (task: { nodeRunId?: string | null; deliveryCommit: string | null }): string => `${task.nodeRunId ?? ""}:${task.deliveryCommit ?? ""}`;

  /** The end of this round's wait, read from the card or written there the first time the round has to wait. */
  function waitDeadline(taskId: string, ceilingMs: number | undefined): number | undefined {
    const store = deps.beforeSlot?.wait;
    const task = deps.readTask(taskId);
    if (!store || !task || ceilingMs === undefined) return undefined;
    const key = roundKey(task);
    const kept = store.read(taskId);
    if (kept && (kept.key === key || kept.key === key + SLOT_MARK)) return kept.until;
    const until = Date.now() + ceilingMs;
    store.write(taskId, key, until);
    return until;
  }

  /**
   * The round got its slot: the card now allows the measure its own ceiling, once per round. A restart in the
   * middle of the measure finds it there, and restarts cannot keep pushing it forward.
   */
  function extendForMeasure(taskId: string, ceilingMs: number | undefined): void {
    const store = deps.beforeSlot?.wait;
    const task = deps.readTask(taskId);
    if (!store || !task || ceilingMs === undefined) return;
    const key = roundKey(task) + SLOT_MARK;
    if (store.read(taskId)?.key !== key) store.write(taskId, key, Date.now() + ceilingMs);
  }

  /** While the card queues: resolves once GitHub has something to say about its commit. */
  function ciAnswers(taskId: string): { answered: Promise<void>; stop: () => void } {
    const gate = deps.beforeSlot!;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let stopped = false;
    const answered = new Promise<void>((resolve) => {
      const again = () => { timer = setTimeout(() => void ask(), gate.pollMs ?? CI_WAIT_POLL_MS); };
      const ask = async () => {
        const state = await gate.ci(taskId).then((ci) => ci.state, () => "absent" as const);
        if (stopped) return;
        if (state === "green" || state === "red" || state === "running") resolve();
        else again();
      };
      again();
    });
    return { answered, stop: () => { stopped = true; clearTimeout(timer); } };
  }

  async function publishForCi(taskId: string): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const refusal = await Promise.race([
      deps.beforeSlot!.publish!(taskId),
      new Promise<string>((resolve) => { timer = setTimeout(() => resolve("the push did not answer in time"), PUBLISH_CEILING_MS); }),
    ]).catch((err: unknown) => err instanceof Error ? err.message : String(err))
      .finally(() => clearTimeout(timer));
    if (refusal) log(`[node-meter] ${taskId.slice(0, 8)}: ramo non pubblicato prima della CI: ${refusal}`);
  }

  /**
   * GitHub first, a slot only when it has nothing to say. `done` = the answer of the measure before review, with no
   * slot taken; `queue` = measure here, giving up on the queue at `until`.
   */
  async function askCiFirst(taskId: string, ceilingMs: number | undefined): Promise<{ done: string | null | undefined } | { queue: number | undefined }> {
    const gate = deps.beforeSlot!;
    let waitSaid = false;
    let unlistedSince: number | undefined;
    let published = !gate.publish;
    const poll = gate.pollMs ?? CI_WAIT_POLL_MS;
    const settle = Math.min(poll, UNLISTED_SETTLE_MS);
    let first = true;
    let until: number | undefined;
    let wasRunning = false;
    for (;;) {
      const task = deps.readTask(taskId);
      if (!task?.deliveryCommit || !inDelivery(task)) return { done: undefined };
      const commit = task.deliveryCommit;
      // The first answer, and the one at the ceiling, are about this commit as it stands now.
      const fresh = first || (until !== undefined && Date.now() >= until);
      first = false;
      const ci = await gate.ci(taskId, { fresh }).catch((err: unknown): DeliveryCi => {
        log(`[node-meter] ${taskId.slice(0, 8)}: CI di GitHub non letta: ${err instanceof Error ? err.message : String(err)}`);
        return { state: "unread" };
      });
      // The delivery moved while GitHub answered: the answer is about another commit.
      if (deps.readTask(taskId)?.deliveryCommit !== commit) continue;
      if (ci.state === "unlisted" && !published) {
        published = true;
        await publishForCi(taskId);
        continue;
      }
      const short = commit.slice(0, 8);
      if (ci.state === "green") {
        giveUp(taskId, `CI di GitHub verde su \`${short}\`: va in review senza rimisurarla qui`);
        await gate.attachEvidence(taskId, commit).catch((err: unknown) => log(`[node-meter] ${taskId.slice(0, 8)}: foto della CI non portate sulla card: ${err instanceof Error ? err.message : String(err)}`));
        gate.wait.clear(taskId);
        return { done: null };
      }
      if (ci.state === "red") {
        if (ci.red === null) giveUp(taskId, `CI di GitHub rossa su \`${short}\` (${ci.failed.join(", ")}), ma il rosso è ereditato da main: non torna all'agente`);
        gate.wait.clear(taskId);
        return { done: ci.red };
      }
      until = waitDeadline(taskId, ceilingMs);
      if (until !== undefined && Date.now() >= until) {
        const state = ci.state === "running" ? "è ancora in corso" : "non dà un esito";
        giveUp(taskId, `attesa prima della review oltre il tetto: la CI di GitHub su \`${short}\` ${state}, va in review senza la misura`);
        return { done: null };
      }
      if (ci.state === "unlisted") unlistedSince ??= Date.now();
      // A commit just pushed has no run listed for a few seconds: not yet a commit with no CI.
      const notYetListed = ci.state === "unlisted" && Date.now() - unlistedSince! < UNLISTED_POLLS * settle;
      // One read GitHub does not answer does not end the wait for a CI seen running.
      const stillRunning: boolean = ci.state === "running" || (ci.state === "unread" && wasRunning);
      wasRunning = stillRunning;
      if (!stillRunning && !notYetListed) return { queue: until };
      if (ci.state === "running" && !waitSaid) {
        waitSaid = true;
        const end = until === undefined ? "" : ` fino alle ${new Date(until).toISOString().slice(11, 16)}Z`;
        giveUp(taskId, `CI di GitHub in corso su \`${short}\`: la aspetto senza occupare un posto di misura${end}`);
      }
      const pause = notYetListed ? settle : poll;
      await new Promise((r) => setTimeout(r, until === undefined ? pause : Math.max(0, Math.min(pause, until - Date.now()))));
    }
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
    if (!deps.declaredChecks(first.projectId).length) return deps.entryCi ? deps.entryCi(taskId) : null;
    if (!deps.checkout) return null;
    const checkout = deps.checkout;
    const redComment = deps.redComment;
    const body = async () => {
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
    };
    for (;;) {
      // No await without the gate: the slot is asked for in the caller's own tick.
      const gate = deps.beforeSlot ? await askCiFirst(taskId, opts?.waitCeilingMs) : { queue: undefined };
      if ("done" in gate) return gate.done;
      const watch = deps.beforeSlot ? ciAnswers(taskId) : undefined;
      const onSlot = watch ? () => { watch.stop(); extendForMeasure(taskId, opts?.waitCeilingMs); opts?.onSlot?.(); } : opts?.onSlot;
      const out = await inSlot(taskId, "beforeReview", onSlot, body, gate.queue, watch?.answered);
      watch?.stop();
      // No slot taken: the next turn asks GitHub again, and says why on the card when the ceiling is what passed.
      if (out === LEFT) {
        if (gate.queue !== undefined && Date.now() >= gate.queue) giveUp(taskId, "nessun posto di misura libero entro il tetto: ricontrollo la CI di GitHub");
        continue;
      }
      // Measured: the wait of this round is over.
      if (out !== undefined) deps.beforeSlot?.wait.clear(taskId);
      return out;
    }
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
