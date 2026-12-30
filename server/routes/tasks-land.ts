/**
 * Landing a task on main: the queue, the auto lander, the land itself, deploy and publish.
 */
import { isNodeCard } from "../lib/node-card";
import { cardOwners, deliveryWaitsOnPerson, isHeld, landOwners, markConflictForPerson, markPersonLook, reviewChosenOnCard } from "../services/step-owners";
import { branchHead, syncBranchHead } from "../services/branch-head";
import { sameCommitPrefix } from "../../shared/step-owners";
import { ciNoVerdictLandNote, realignedMeasuredNote } from "../../shared/person-copy";
import { barNotQueuedWhy, clock, createLandStall, landHandToPerson } from "../services/land-stall";
import { commitCiGreen, createSharedCommitCi } from "../services/commit-ci-green";
import { githubRedMessage, sqliteReviewWaitStore, type DeliveryCi } from "../services/node-review-gate";
import { REVIEWER_ANSWER_NOTE, REVIEW_CAPPED_NOTE } from "../services/red-bounce";
import { ciVerdictMissing, type CheckRun } from "../../shared/board";
import { FRESH_SESSION_NOTE } from "../../shared/task-comment-service";
import { landFallout, type TaskAutoMerge } from "../services/task-automerge";
import { spawnCapped } from "../services/ci-evidence";
import { createEntryCiGate, entryCiRefusal } from "../services/entry-ci-gate";
import type { LandingState } from "../services/landing-audit";
import { mainRedStop } from "../services/main-ci-watch";
import { sqliteZeroJobRerunStore } from "../services/ci-zero-job-rerun";
import { createCiRerunAsk } from "./tasks-ci-rerun";
import { CHECKS_NEVER_MEASURED_STOP, CHECKS_NO_CI_VERDICT_STOP, CHECKS_RUNNING_STOP, createSilentDoneHold, createUnmeasuredStop, repairsMainCiIn } from "./tasks-land-unmeasured";
import { createLandingQueue, type LandingTicket, type LandOutcomeResult } from "../services/landing-queue";
import { createAttemptLiveness } from "./tasks-land-attempts";
import { autoLandVerdict, createAutoLander, personSpokeSinceReview, SCHEDULED_REVIEW_PREFIX, sameCommit, scheduledReviewCmd, type AutoLandBoard } from "../services/auto-land";
import { readWorkflowRules } from "../services/board-workflow";
import { readReviewCi, REVIEW_CI_NOTE_PREFIX, REVIEW_CI_UNREAD_NOTE, reviewCiExpiredNote } from "../services/review-ci-gate";
import type { Task } from "../services/tasks";
import { CI_WAIT_POLL_MS, createNodeDeliveryMeter } from "../services/node-delivery-meter";
import { attachCardEvidence } from "../services/ci-evidence-fault";
import type { StopCause } from "../lib/abort-cause";
import { createCiPhase, landedOnMain } from "./tasks-ci-phase";
import { githubMergeQueueMode } from "../services/land-merge-queue";
import { readCardPullRequest } from "../services/card-pull-request";
import { createStaleChecksNoter } from "../services/stale-checks-note";
import { ownChangesBetween } from "./tasks-git";
import { isServerRepo, requestCardProcessStop } from "./tasks-shared";
import { releaseLandedMain } from "./tasks-land-release";
import type { TasksCore, TasksLate } from "./tasks-scope";
import { createLandConflicts, closedOnPurpose, stayedClosedLine } from "./tasks-land-conflict";
import { createReviewSweep, orderForSweep, sqliteRemeasureStore } from "./tasks-review-sweep";
import { wireReviewSignals } from "./tasks-review-signals";
import { VERDICT_REVIEW_MINUTES } from "../../shared/review-place-field";
import { checksLanes } from "./tasks-checks-delivery";
import { createNothingToLand } from "./tasks-land-nothing";
import { restReason, settleIfAlreadyLanded, staysOpenNote } from "./tasks-land-proof";
import { WORK_UNCLEAR, workOnPublishedMain, workTakenBackNote } from "../services/work-on-main";
import { sightOkHoldOf, sightDelegationFor, sightDelegatedNow, mergeVerdictStands, judgedWithNothingToLand, judgedCommitTag, NOTHING_TO_LAND_HEAD } from "../services/visual-ok-gate";
import { mkdtempSync, rmSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { commentAuthorLabel, isAgentAuthor } from "../../shared/comment-author";
import { memoryBrakeHolds } from "../services/review-checks-brakes";
import { isHeldByBounceCap } from "../services/tasks/review-bounce";
import { inspectDelivery } from "../services/scheduled-review-inspect";
import { buildSensePrompt, readCardVerdict, deliveryClaimWords, deliveryDiff, deliveryPrBody, earlierSendBack, prMark, diffIsClipped, newSenseNonce, falseMainClaims, isOnMain, runSense, senseModelFor, splitDiff, threadLinesOf } from "../services/scheduled-review-sense";
import { cardWorkDirs } from "../services/card-work-dirs";
import { cardOriginLost, cardRequestSources } from "../services/request-audit";
import { waitsLine } from "../../shared/waits-on-person"; import { resolveOwnerNames } from "../services/app-settings";
import { askIsAgentsOwn, classifyAsk, MAX_TECHNICAL_BOUNCES, openQuestionOf, TECHNICAL_ASK_NOTE, technicalAskNote } from "../services/review-ask-classifier";
import { isReconcilerOn } from "../services/bounce-rounds"; import { inCiPhase, MAX_SENSE_TEXT, reviewScheduled, scheduledReviewDue, type ScheduledReviewCard, type ScheduledReviewOutcome, type SenseOptions } from "../services/scheduled-review";

/** What a queued land is asked besides landing. */
export interface LandRunOpts {
  /** Do not realign the branch: the bar measured the delivered commit. */
  noRealign?: boolean;
  /**
   * The explicit gesture that lands with the CI silent: the button that SAYS "anyway", `force: true`
   * on the API. It lifts the `unknown`-with-no-CI-verdict stop below and NOTHING else: a bar still
   * `running`, or never measured at all, stays refused, because there the land would race a measure
   * instead of skipping a broken one.
   */
  force?: boolean;
  /**
   * The automatic land's verdict again, handed to `tryMerge` as `beforeMerge` (in the
   * repo's queue, just before the merge), told the full sha; a string = stop for that reason.
   */
  recheck?: (commit: string | null) => Promise<string | null>;
  signer?: string; // who asked (`resolveRequestSigner`): an empty branch closes signed by them
}

export function createTasksLand(core: TasksCore, late: TasksLate) {
  const { ctx, opts, svc, attempts, db, broadcastToAll, dispatcher } = core;
  const { runningAttempts, cardTurnIsLive, closeOrphanAttempts } = createAttemptLiveness(core);
  const reapAfterLand: TasksLate["reapAfterLand"] = (...args) => late.reapAfterLand(...args);
  const sweepRemoteDelivery: TasksLate["sweepRemoteDelivery"] = (...args) => late.sweepRemoteDelivery(...args);
  const capturaConsegna: TasksLate["capturaConsegna"] = (...args) => late.capturaConsegna(...args);
  const runChecksGate: TasksLate["runChecksGate"] = (...args) => late.runChecksGate(...args);

  /**
   * Sends a card the land pulled back (conflict, failed land) to whoever has to redo the work.
   * With a bound session that session resumes. Without one (a card running on a node has no
   * `assigned_topic_id`, and neither does a session released by a restart) `resume` returns
   * silently: the card stayed `in_progress` with nobody on it and held the node slot forever
   * (card f4dbe271, 17-19/11: the model-proxy token rotation waited two days for a "busy" slot).
   * So it goes back to the queue, where the dispatcher launches it again with the thread.
   */

  function sendBackAfterLand(projectId: string, taskId: string, message: string): void {
    // Taken, or its work is a person's: the card stays where the land left it, with the note already on it.
    if (!dispatcher || svc.agentBarred(taskId)) return;
    const cur = svc.get(taskId, { projectId })?.task;
    if (cur && cur.status === "in_progress" && !cur.assignedTopicId) {
      try {
        const queued = svc.update({ taskId, actor: "human", by: "system", projectId, patch: { status: "todo" } });
        // The hand-off to the agent travels in the thread: a fresh session has nothing else to read.
        try { svc.addComment({ taskId, author: "system", kind: "service", content: `${message}\n\n${FRESH_SESSION_NOTE}` }); } catch { /* the requeue is what matters */ }
        broadcastToAll({ type: "task:updated", projectId, task: queued });
        if (queued.status === "todo") dispatcher.onEnterTodo(projectId, taskId);
        return;
      } catch (err) { console.warn(`[land] ${taskId} non rimessa in coda dopo il ritiro:`, err); }
    }
    dispatcher.resume(taskId, message).catch((err) => console.warn(`[Tasks] resume after land retreat failed for ${taskId}:`, err));
  }

  /**
   * Taglia il turno VIVO di una card: ferma il processo dell'agente e chiude i
   * tentativi in corso. Non tocca lo stato — dove finisce la card lo decide chi
   * chiama (parcheggiata dal bottone «Ferma», chiusa da un land riuscito).
   *
   * `false` = non c'era niente da tagliare, e chi chiama può smettere lì.
   *
   * Chi chiama DEVE aver già scritto lo stato finale: la fine del turno passa da
   * `onTurnEnd`, che su una card ancora `in_progress` RIPRENDE l'agente
   * (`shouldResume` è vero per tutto tranne un rifiuto del modello). Tagliare
   * prima di chiudere la card significa quindi farla ripartire — su `done` la
   * stessa strada si limita a spegnere il chip.
   */
  function cutLiveTurn(
    t: { id: string; assignedTopicId: string | null; dispatchState: string | null },
    reason: string,
    // A person's Stop on the card is `user`; the machine closing it is not (card C9).
    cause: StopCause,
  ): boolean {
    const running = runningAttempts(t.id);
    if (!cardTurnIsLive(t, running)) return false;
    // Dedup: il tentativo 1 è anche il topic legato al task.
    const keys = new Set<string>();
    for (const id of [t.assignedTopicId, ...running.map((a) => a.topicId)]) {
      if (id) keys.add("topic:" + id.slice(0, 8));
    }
    dispatcher?.onLeaveTodo(t.id); // sgancia un grace timer ancora pendente (queued)
    for (const a of running) {
      try { attempts.finish(a.id, { state: "failed", error: reason }); }
      catch { /* best-effort: il taglio del turno conta più della riga */ }
    }
    // Tree first, turn second: see `killAgentTree`'s doc for why the order is
    // load-bearing, not cosmetic.
    if (opts?.killAgentTree) {
      for (const key of keys) void opts.killAgentTree(key).catch(() => { /* best-effort */ });
    }
    if (opts?.abortTurn) {
      for (const key of keys) void opts.abortTurn(key, cause).catch(() => { /* best-effort */ });
    }
    return true;
  }

  /**
   * La fila dei land, una per progetto: le fusioni toccano tutte main nello
   * stesso checkout, quindi vanno in ordine. Il punto NON è che siano in fila —
   * `task-automerge` già serializzava le sue operazioni git — è che chi arriva
   * mentre una è in corso adesso si ACCODA con un ticket interrogabile, invece
   * di essere una promise fluttuante che nessuno tiene (`void landTask(...)`).
   */
  const landings = opts?.landings ?? createLandingQueue({ log: (m) => console.warn(m) });

  /**
   * Accoda il land di una card e restituisce il suo ticket (subito, senza
   * aspettare git). Ogni percorso che atterra una card passa da qui: il bottone
   * «Landa», la quick-reply dell'agente, e il trascinamento in Done.
   */
  function enqueueLand(projectId: string, taskId: string, landOpts?: LandRunOpts): LandingTicket {
    const direct = ciPhase.landThenMeasure(projectId, taskId, landOpts); // `after`: land at once, the CI reads main later
    if (direct) return direct as LandingTicket;
    if (enterCiPhase(projectId, taskId, landOpts)) {
      const at = ciPhase.pending(projectId).indexOf(taskId);
      return { taskId, phase: "queued", ahead: at > 0 ? at : 0, queuedAt: new Date().toISOString(), settledAt: null, error: null, outcome: null, reason: null };
    }
    return landDirect(projectId, taskId, landOpts);
  }

  /** The land itself, behind the CI phase (or instead of it, on a board without CI rows). */
  function landDirect(projectId: string, taskId: string, landOpts?: LandRunOpts): LandingTicket {
    // PRIMA di accodare, non dopo: fra l'accodamento e la fusione la card non è
    // su main, e in quella finestra deve dirlo.
    try { opts?.markLandPending?.(taskId); } catch (err) { console.warn("[land] timbro di attesa fallito per", taskId, err); }
    // LA RICHIESTA LASCIA UNA TRACCIA, e non è un lusso: il 13/08 tre card sono
    // passate a `done` col ramo mai arrivato su main e nel thread — come nel log
    // del server — non c'era una riga sul tentativo. La coda vive in memoria,
    // quindi un riavvio fra l'accodamento e la fusione se la porta via: quella
    // riga è tutto ciò che resta a dire che un land era stato chiesto.
    try {
      svc.addComment({
        taskId, author: "system",
        // Ricevuta interna, e il commento qui accanto lo dice: esiste perché la
        // coda vive in RAM e un riavvio la perderebbe. È un log, non una parola.
        kind: "service",
        // One row per card, rewritten at every attempt (60 copies on bf70eede).
        replaces: "Land accodato:",
        content: "Land accodato: la card si chiude solo quando il merge è CONFERMATO su main.",
      });
      const t = svc.get(taskId, { projectId })?.task;
      if (t) broadcastToAll({ type: "task:updated", projectId, task: t });
    } catch (err) { console.warn("[land] traccia della richiesta non scritta per", taskId, err); }
    return landings.enqueue(projectId, taskId, () => landTask(projectId, taskId, landOpts));
  }

  /**
   * THE CARD THAT NEEDS NO ONE LANDS ITSELF (`services/auto-land.ts`).
   * Called after a delivery enters review, from the agent's door and from the
   * node lane once its bar is measured. The land it queues is told not to
   * realign the branch: the bar measured the delivered commit.
   */
  const autoLandBoard = (projectId: string): AutoLandBoard => {
    const settings = svc.getBoardSettings(projectId);
    return { autoMerge: settings.dispatchAutoMerge, declaredChecks: settings.reviewChecks.length, scheduledReview: reviewerRuns(projectId), requireVerdict: true };
  };
  const reviewerRuns = (projectId: string): boolean => scheduledMinutes(projectId) > 0 || isReconcilerOn(db, projectId);
  /** A card as the automatic land judges it: with who does each of its steps. */
  const withOwners = <T extends { id: string; projectId: string; description?: string | null }>(task: T) =>
    ({ ...task, waitsOnOwner: waitsLine(task.description, resolveOwnerNames()) !== null, ...landOwners(db, task.id, svc.getBoardSettings(task.projectId).dispatchAutoMerge) });
  /** The independent review's pace for this card, 0 = it does not run. */
  const reviewMinutesFor = (t: Task): number => {
    if (isHeld(db, t.id) || isReconcilerOn(db, t.projectId)) return 0; // "on": the one reviewer is the reconciler's
    const owners = cardOwners(db, t.id, svc.getBoardSettings(t.projectId).dispatchAutoMerge);
    if (owners.review === "person") return 0;
    const board = scheduledMinutes(t.projectId);
    if (board > 0) return board;
    // Off on the board, it still runs where a verdict is needed: the card asked for it, or would merge alone.
    const wouldMerge = owners.approval !== "person"
      && (t.labels.some((l) => l.label === "invisibile") || sightDelegatedNow(svc, t.projectId, t.id));
    return reviewChosenOnCard(db, t.id) || wouldMerge ? VERDICT_REVIEW_MINUTES : 0;
  };
  const reviewerCleared = (taskId: string, commit: string): boolean =>
    !!db.query("SELECT 1 FROM tasks, json_each(tasks.checks_json) r WHERE tasks.id = ? AND json_extract(r.value, '$.cmd') = ? AND json_extract(r.value, '$.ok') = 1")
      .get(taskId, scheduledReviewCmd(commit));
  /** The land will not take this commit: the card says it is a person's turn. */
  const leftToPerson = (taskId: string, commit: string | null): void => {
    if (!markPersonLook(db, taskId, commit)) return;
    const fresh = svc.get(taskId)?.task;
    if (fresh) broadcastToAll({ type: "task:updated", projectId: fresh.projectId, task: fresh });
  };
  const waitStall = createLandStall({ maxMs: opts?.landWaitCapMs ?? 3 * 60 * 60_000 });
  const handToPerson = landHandToPerson(svc, broadcastToAll);
  /** Cards whose person-decided land waits for git to read main: the sweep relaunches them, CI phase or not. */
  const unreadLands = new Set<string>();
  const unreadStall = createLandStall({ maxMs: opts?.landWaitCapMs ?? 3 * 60 * 60_000 });
  /** A land that cannot read whether the work is still on main closes nothing and drops no decision. */
  const waitForGit = (projectId: string, taskId: string, automaticAsk: boolean): { outcome: "waiting" | "skipped"; reason: string } => {
    const task = svc.get(taskId, { projectId })?.task;
    const wait = unreadStall.round(taskId, task?.status === "review");
    if (!wait.retry) {
      unreadLands.delete(taskId);
      handToPerson(projectId, taskId, `${WORK_UNCLEAR} dalle ${clock(wait.since)} (${wait.rounds} giri)`);
      return { outcome: "skipped", reason: WORK_UNCLEAR };
    }
    if (task?.status !== "review") return { outcome: "skipped", reason: WORK_UNCLEAR };
    // An automatic land is offered once per commit: forgotten, the next sweep offers it again.
    if (automaticAsk || task.landIntent === "auto") autoLander.forget(taskId);
    else {
      if (!task.landIntent) svc.setLandIntent({ taskId, who: "human" });
      unreadLands.add(taskId);
    }
    svc.addComment({ taskId, author: "system", kind: "service", once: true, content: `Land in attesa: ${WORK_UNCLEAR}. La decisione resta, riprovo al prossimo giro.` });
    const fresh = svc.get(taskId, { projectId })?.task;
    if (fresh) broadcastToAll({ type: "task:updated", projectId, task: fresh });
    return { outcome: "waiting", reason: WORK_UNCLEAR };
  };
  const autoLander = createAutoLander({
    read: (taskId, projectId) => {
      const got = svc.get(taskId, { projectId });
      if (!got) return undefined;
      // `Task` has no `archived` field and `svc.get` serves archived cards too:
      // the flag is read from the row, at the moment of asking.
      const row = db.query("SELECT archived FROM tasks WHERE id = ?").get(taskId) as { archived?: number } | null;
      return { ...got, task: { ...withOwners(got.task), archived: !!row?.archived } } as ReturnType<Parameters<typeof createAutoLander>[0]["read"]>;
    },
    board: (projectId) => autoLandBoard(projectId),
    land: (projectId, taskId, recheck) => enqueueLand(projectId, taskId, { noRealign: true, recheck }),
    note: (taskId, text) => {
      svc.addComment({ taskId, author: "system", kind: "service", content: text });
    },
    // Same stuck state as `returnToCiPhase`'s human path (`stale-checks-note.ts`),
    // for `landIntent: "auto"`: the verdict used to only reach the server log.
    noteStaleChecks: createStaleChecksNoter(svc),
    files: opts?.deliveryFiles,
    head: async (taskId) => {
      const task = svc.get(taskId)?.task;
      if (!opts?.integrationRepo || !task?.deliveryBranch) return undefined;
      const repo = await opts.integrationRepo(taskId);
      return repo ? branchHead(repo, task.deliveryBranch) : undefined;
    },
    leftToPerson: (taskId, commit) => leftToPerson(taskId, commit),
    headMoved: (taskId) => {
      void capturaConsegna(taskId)
        .then(() => { const fresh = svc.get(taskId)?.task; if (fresh) broadcastToAll({ type: "task:updated", projectId: fresh.projectId, task: fresh }); })
        .catch((err) => console.warn(`[auto-land] ${taskId.slice(0, 8)}: new head not captured:`, err));
    },
    referenced: opts?.deliveryReferenced,
    personPaths: (projectId) => readWorkflowRules(db, projectId).personPaths, sightDelegated: (taskId, projectId) => sightDelegatedNow(svc, projectId, taskId),
    // A board with a CI phase (before or after the land) does not wait for every open turn on the server: a
    // person's "Landa" never did, the reload resumes the turns it cuts, and waiting for zero turns on a
    // working board meant waiting forever (3 hours, then the card stayed in review). Others keep the wait.
    liveTurns: opts?.liveTurnCount,
    waitsForTurns: (taskId) => { const projectId = svc.get(taskId)?.task.projectId; return !projectId || ciPhase.boardCiMode(projectId) === "off"; },
    cardTurnLive: (taskId) => {
      const t = svc.get(taskId)?.task;
      return !!t && cardTurnIsLive(t);
    },
    pollMs: opts?.autoLandPollMs,
    log: (line) => console.warn(line),
  });

  /** GitHub's CI of the commit a node delivery carries, with a red inherited from main told apart from the card's own. */
  // The shared list lasts a third of a poll: a verdict is seen at most a poll and a third after GitHub has it.
  const sharedCi = createSharedCommitCi((opts?.nodeCiPollMs ?? CI_WAIT_POLL_MS) / 3);
  const deliveryCi = async (taskId: string, ask?: { fresh?: boolean }): Promise<DeliveryCi> => {
    const t = svc.get(taskId)?.task;
    if (!t?.deliveryCommit) return { state: "absent" };
    const repo = (await opts?.integrationRepo?.(taskId).catch(() => null)) || "";
    const ci = await sharedCi(repo, t.deliveryCommit, ask);
    if (ci.state !== "red") return ci;
    // A wide pull request runs the unit shards too: main's job for them is `unit`.
    const asChecks = [...new Set(ci.failed.map((name) => name.replace(/^unit \(\d+\)$/, "unit")))].map((name) => ({ name, cmd: "", ok: false, code: 1, ms: 0, timedOut: false, tail: "" }));
    const inherited = await ciPhase.inheritedRedOf(t.projectId, { ...t, checks: asChecks }).catch(() => null);
    return { state: "red", failed: ci.failed, red: inherited ? null : githubRedMessage(t.deliveryCommit, ci) };
  };

  const waitForNodeEntryCi = createEntryCiGate({
    store: sqliteReviewWaitStore(db), run: opts?.reviewCiRun, pollMs: opts?.entryCiPollMs,
    note: (taskId, content) => svc.addComment({ taskId, author: "system", kind: "comment", content, replaces: REVIEW_CI_NOTE_PREFIX, once: true }),
  });
  const nodeMeter = createNodeDeliveryMeter({
    readTask: (taskId) => {
      const t = svc.get(taskId)?.task;
      return t && { ...t, nodeRunId: svc.nodeRunOf(taskId) };
    },
    entryCi: async (taskId) => {
      const t = svc.get(taskId)?.task;
      const repo = t?.deliveryCommit && t.deliveryBranch ? await opts?.integrationRepo?.(taskId).catch(() => null) : null;
      if (!t?.deliveryCommit || !t.deliveryBranch || !repo) return null;
      // The node sends a bundle: without the push there is no pull request CI to wait for.
      const refused = await opts?.publishNodeBranch?.(taskId).catch((err: unknown) => String(err));
      if (refused) console.warn(`[node-meter] ${taskId.slice(0, 8)}: branch not published before the CI gate: ${refused}`);
      const delivery = { repo, branch: t.deliveryBranch, commit: t.deliveryCommit };
      const ci = await waitForNodeEntryCi(taskId, delivery, () => svc.get(taskId)?.task.status === t.status);
      return ci ? entryCiRefusal(ci, delivery.commit) : null;
    },
    beforeSlot: {
      ci: deliveryCi, wait: sqliteReviewWaitStore(db), pollMs: opts?.nodeCiPollMs, publish: opts?.publishNodeBranch,
      attachEvidence: async (taskId, sha) => {
        const cwd = await opts?.integrationRepo?.(taskId);
        if (cwd) await attachCardEvidence({ svc, taskId, run: (argv, dir) => spawnCapped(argv, dir), at: { sha, cwd } });
      },
    },
    declaredChecks: (projectId) => svc.getBoardSettings(projectId).reviewChecks,
    checkout: opts?.nodeDeliveryCheckout,
    runGate: (taskId, projectId, legMs, checkout) => runChecksGate(taskId, projectId, legMs, checkout), cancelGate: (taskId) => late.cancelChecks(taskId),
    recapture: async (taskId) => {
      await capturaConsegna(taskId);
      const t = svc.get(taskId)?.task;
      if (t) broadcastToAll({ type: "task:updated", projectId: t.projectId, task: t });
    },
    // A red measure sends the card back to its agent; anything else is offered to the automatic land.
    tryLand: async (projectId, taskId) => {
      if (await bounceRed(projectId, taskId)) return;
      return afterDelivery(projectId, taskId);
    },
    // The red the agent reads before review: only the card's own, an inherited one is no reason to hold it back.
    redComment: (taskId) => ciPhase.redCommentOf(taskId),
    note: (taskId, text) => {
      try { svc.addComment({ taskId, author: "system", kind: "service", content: text }); }
      catch { /* best-effort: the log line is the fallback record */ }
    },
    log: (line) => console.warn(line),
  });

  const ciPhase = createCiPhase({
    svc, db, dispatcher,
    broadcast: (msg) => broadcastToAll(msg),
    cardTurnIsLive: (t) => cardTurnIsLive(t),
    landDirect: (projectId, taskId, landOpts) => landDirect(projectId, taskId, landOpts as LandRunOpts | undefined),
    markLandPending: opts?.markLandPending,
    whenLanded: (taskId) => landings.whenSettled(taskId),
    landStatus: (taskId) => landings.status(taskId),
    tryAutoLand: (projectId, taskId) => autoLander.tryLand(projectId, taskId),
    integrationRepo: opts?.integrationRepo, mainCiPort: opts?.mainCiPort,
    integrationMeasure: opts?.integrationMeasure,
    integrationCollectMs: opts?.integrationCollectMs,
    landedByPullRequest: opts?.autoMerge && "landedPullRequestProof" in opts.autoMerge
      ? async (taskId, commit) => !!(await (opts.autoMerge as TaskAutoMerge).landedPullRequestProof(taskId, commit).catch(() => null))
      : undefined,
    deliveryCarried: opts?.deliveryCarried,
    cardPullRequest: opts?.integrationRepo ? readCardPullRequest : undefined,
    mergeQueueMode: opts?.mergeQueueMode ?? (opts?.integrationRepo ? githubMergeQueueMode(opts.integrationRepo) : undefined),
    filesBetween: opts?.integrationFilesBetween ?? (opts?.integrationRepo
      ? async (taskId, from, to) => {
        const repo = await opts.integrationRepo!(taskId).catch(() => null);
        return repo ? ownChangesBetween(repo, from, to) : null;
      }
      : undefined),
  });
  const { bounceRed, enterCiPhase } = ciPhase;
  const afterDelivery: typeof ciPhase.afterDelivery = (projectId, taskId) => {
    closeOrphanAttempts(taskId);
    return ciPhase.afterDelivery(projectId, taskId);
  };

  const { conflictStep, returnConflict, landConflict, cappedOut } = createLandConflicts({
    db, svc, opts, capture: capturaConsegna, turnIsLive: cardTurnIsLive, broadcast: broadcastToAll,
    onNode: (task) => isNodeCard(ctx.machineStore, task),
    bounce: (projectId, taskId, message) => ciPhase.bounceWithReason(projectId, taskId, message),
    sendBack: sendBackAfterLand,
  });

  const landInFlight = (projectId: string, taskId: string): boolean => {
    const phase = landings.status(taskId)?.phase;
    return phase === "queued" || phase === "running" || ciPhase.pending(projectId).includes(taskId);
  };
  const reviewSweep = createReviewSweep({
    svc, broadcastToAll, runChecksGate, capturaConsegna, nodeMeter, bounceRed, afterDelivery,
    bounceWithReason: ciPhase.bounceWithReason, returnConflict, reviewPrMergeable: opts?.reviewPrMergeable,
    landInFlight,
    reviewerCovers: (projectId) => { try { return (readWorkflowRules(db, projectId).reviewerCovers ?? []).length > 0; } catch { return false; } },
    // Same cap the checks gate holds: a second serialization held review cards still.
    maxConcurrent: checksLanes(),
    remeasureStore: sqliteRemeasureStore(db),
    conflictOwner: (taskId) => {
      const projectId = svc.get(taskId)?.task.projectId;
      return projectId ? cardOwners(db, taskId, svc.getBoardSettings(projectId).dispatchAutoMerge).conflict : "ai";
    },
    onConflictForPerson: (taskId, commit) => {
      if (!markConflictForPerson(db, taskId, commit)) return;
      svc.addComment({ taskId, author: "system", kind: "service", content: "La consegna è in conflitto con main e il conflitto è tuo: tocca a una persona risolverlo." });
      const fresh = svc.get(taskId)?.task;
      if (fresh) broadcastToAll({ type: "task:updated", projectId: fresh.projectId, task: fresh });
    },
    githubCiGreen: async (t) => !!t.deliveryCommit && commitCiGreen((await opts?.integrationRepo?.(t.id).catch(() => null)) || "", t.deliveryCommit),
  });
  const { unmeasuredInReview, remeasureInReview, probeConflict } = reviewSweep;
  const reviewSignals = wireReviewSignals({ db, opts, landInFlight, autoLander, nodeMeter, reviewSweep });
  /**
   * The card that waits for a broken CI unblocks itself: the zero-job runs of
   * its commit are asked to run again, within the ceiling the store keeps on the
   * card (`services/ci-zero-job-rerun.ts`).
   */
  const askCiToRunAgain = createCiRerunAsk({
    svc, broadcast: broadcastToAll, integrationRepo: opts?.integrationRepo, store: sqliteZeroJobRerunStore(db),
    port: opts?.zeroJobRerunPort, repoName: opts?.zeroJobRerunRepoName,
  });

  /**
   * THE SCHEDULED REVIEW (`services/scheduled-review.ts`): a card with a green bar is looked at by the clock when
   * its board turned the rule on. The pass runs in the background, one card at a time (it runs tests for
   * minutes), and it never lands by itself: a clearing verdict becomes a row of the bar and the land is asked of
   * `autoLander`, whose verdict holds everything else (the bar on the commit, a person who spoke, open steps).
   */
  const scheduledRunning = new Set<string>();
  const MAX_SCHEDULED_PASSES = 3;
  const MAX_UNMEASURED_PASSES = 3;
  /**
   * Model judgments of the last 24 hours: a cap on what the seats plus the start on green can spend. It lives in
   * the database, not in memory: the server reloads on every save under `server/`, and a counter that restarts
   * with it would never hold anything back.
   */
  const MAX_SENSE_CALLS_PER_DAY = 60;
  const SENSE_WINDOW_MS = 86_400_000;
  const senseCallsToday = (): number => {
    const row = db.query("SELECT COUNT(*) AS n FROM scheduled_review_judgments WHERE at >= ?").get(Date.now() - SENSE_WINDOW_MS) as { n: number } | null;
    return row?.n ?? 0;
  };
  const recordSenseCall = (): void => {
    const now = Date.now();
    db.run("INSERT INTO scheduled_review_judgments (at) VALUES (?)", [now]);
    db.run("DELETE FROM scheduled_review_judgments WHERE at < ?", [now - SENSE_WINDOW_MS]);
  };
  const unmeasuredPasses = new Map<string, { commit: string; count: number }>();
  const scheduledMinutes = (projectId: string): number => {
    try { return readWorkflowRules(db, projectId).scheduledReviewMinutes; } catch { return 0; }
  };

  /** The classes this board's reviewer covers (`reviewerCovers`); empty = the plain pass. */
  const reviewerCovers = (projectId: string): readonly string[] => {
    try { return readWorkflowRules(db, projectId).reviewerCovers ?? []; } catch { return []; }
  };
  /** A board that declares no bar and a card with no row of its own: nothing could ever be green. */
  const boardHasBar = (t: Task): boolean => {
    try { return svc.getBoardSettings(t.projectId).reviewChecks.length > 0 || (t.checks ?? svc.get(t.id, { projectId: t.projectId })?.task.checks ?? []).length > 0; } catch { return true; }
  };
  /** A pass this card is due for although its bar says nothing: the board covers classes, declares no bar, or the card delivers nothing. */
  const coveredWithoutBar = (t: Task): boolean => {
    if (reviewerCovers(t.projectId).length === 0) return false;
    if (!t.deliveryBranch && !t.deliveryCommit) return true;
    return (t.checksState === null || t.checksState === "unknown") && !boardHasBar(t);
  };

  function startScheduledPass(t: Task, immediate = false): void {
    const minutes = reviewMinutesFor(t);
    if (minutes <= 0 || scheduledRunning.size >= MAX_SCHEDULED_PASSES || scheduledRunning.has(t.id)) return;
    // The pass runs tests and a model session outside the checks gate: it yields to the same brake (swap, load, memory floor) and to the day cap. The next sweep asks again.
    if (memoryBrakeHolds(opts?.checksMemoryFloor)) return;
    // A pass takes a lane of the checks gate only while one is free, so delivery checks have the precedence. The sharing is one-way: the gate does not count passes, so the real ceiling is lanes plus passes (at most 2 x lanes), not a single cap.
    if (checksLanes() - late.checksRunning() - scheduledRunning.size < 1) return;
    if (senseCallsToday() >= MAX_SENSE_CALLS_PER_DAY) { console.warn(`[scheduled-review] daily cap of ${MAX_SENSE_CALLS_PER_DAY} model judgments reached: pass skipped for ${t.id.slice(0, 8)}`); return; }
    const stamp = db.query("SELECT ai_review_reminded_at AS at, archived, prior_commit AS prior FROM tasks WHERE id = ?").get(t.id) as { at?: string | null; archived?: number; prior?: string | null } | null;
    if (stamp?.archived) return;
    const thread = svc.get(t.id, { projectId: t.projectId });
    if (thread && judgedWithNothingToLand(thread)) return;
    const card: ScheduledReviewCard = {
      id: t.id, projectId: t.projectId, status: t.status, humanAsk: t.humanAsk ?? null,
      deliveryBranch: t.deliveryBranch ?? null, deliveryCommit: t.deliveryCommit ?? null,
      checksState: t.checksState ?? null, checksCommit: t.checksCommit ?? null,
      lastPassAt: stamp?.at ?? null, reviewAt: t.reviewAt ?? t.updatedAt ?? null,
      // A send-back clears the delivery and keeps its commit as `prior_commit`: the same commit delivered again asks for more.
      sentBackOnCommit: sameCommit(stamp?.prior ?? null, t.deliveryCommit ?? null),
      // A row of the bar on this commit is a verdict already written: a held land does not redo the tests.
      judgedCommit: !!t.deliveryCommit && !!(t.checks ?? svc.get(t.id, { projectId: t.projectId })?.task.checks)?.some((r) => r.ok && r.cmd === scheduledReviewCmd(t.deliveryCommit!)),
      humanAskClass: t.humanAskClass ?? null, title: t.text, description: t.description ?? "", boardHasBar: boardHasBar(t),
      landIntent: t.landIntent ?? null, stage: t.stage ?? null,
    };
    if (!scheduledReviewDue(card, Date.now(), minutes, { immediate, noDelivery: reviewerCovers(t.projectId).length > 0 })) return;
    // A commit that could not be measured MAX_UNMEASURED_PASSES times in a row is left alone until it changes.
    const tries = unmeasuredTries(t.id, card.deliveryCommit ?? "");
    if (tries >= MAX_UNMEASURED_PASSES) return;
    scheduledRunning.add(t.id);
    void runScheduledPass(t, card)
      .then((outcome) => {
        // The reviewer handed this delivery to a person: the card says so (`waitOnPerson`) for as long as it holds this commit.
        if (outcome === "person" && card.deliveryCommit) {
          db.run("UPDATE tasks SET ai_review_person_commit = ? WHERE id = ?", [card.deliveryCommit, t.id]);
          leftToPerson(t.id, card.deliveryCommit);
        }
        if (outcome !== "unmeasured") { unmeasuredPasses.delete(t.id); return; }
        unmeasuredPasses.set(t.id, { commit: card.deliveryCommit ?? "", count: tries + 1 });
        if (tries + 1 === MAX_UNMEASURED_PASSES) giveUpOnReading(card);
      })
      .catch((err) => console.warn(`[scheduled-review] ${t.id.slice(0, 8)}:`, err))
      .finally(() => { scheduledRunning.delete(t.id); });
  }

  /** Passes in a row that could not measure this commit; after a restart, read back from the table of outcomes. */
  function unmeasuredTries(taskId: string, commit: string): number {
    const known = unmeasuredPasses.get(taskId);
    if (known) return known.commit === commit ? known.count : 0;
    const last = db.query("SELECT outcome FROM scheduled_review_outcomes WHERE task_id = ? AND commit_sha IS ? ORDER BY rowid DESC LIMIT ?")
      .all(taskId, commit || null, MAX_UNMEASURED_PASSES) as { outcome: string }[];
    const read = last.findIndex((r) => r.outcome !== "unmeasured");
    return read === -1 ? last.length : read;
  }

  /** No pass will read this commit again: the card says why and becomes a person's. */
  function giveUpOnReading(card: ScheduledReviewCard): void {
    const fresh = svc.get(card.id, { projectId: card.projectId })?.task;
    if (!fresh || fresh.status !== "review" || inCiPhase(fresh)) return;
    const commit = card.deliveryCommit ?? "";
    const row = db.query("SELECT reason FROM scheduled_review_outcomes WHERE task_id = ? AND commit_sha IS ? ORDER BY rowid DESC LIMIT 1").get(card.id, commit || null) as { reason: string } | null;
    const head = `${REVIEW_CAPPED_NOTE} \`${commit.slice(0, 8)}\``;
    const why = row?.reason || "il repository della card non si legge"; // allow-italian: note on the card
    svc.addComment({ taskId: card.id, author: "system", kind: "service", content: `${head}: non è riuscito a leggere il lavoro in ${MAX_UNMEASURED_PASSES} tentativi, serve una persona. Ultimo motivo: ${why}`, replaces: head, once: true }); // allow-italian: note on the card
    if (commit) {
      db.run("UPDATE tasks SET ai_review_person_commit = ? WHERE id = ?", [commit, card.id]);
      leftToPerson(card.id, commit);
    }
    const said = svc.get(card.id, { projectId: card.projectId })?.task;
    if (said) broadcastToAll({ type: "task:updated", projectId: card.projectId, task: said });
  }

  /** A bar that just turned green: the pass starts now, not at the next sweep (a delegated landing keeps its own door). */
  const GREEN_START_DELAY_MS = 500;
  function startScheduledPassOnGreen(t: Task): void {
    if (t.status !== "review" || t.landIntent === "human") return;
    // The green is written while the leg that measured it still holds its lane: counting it would leave no free lane on a one-lane machine. The pass starts after the leg let go, from the card as it is then.
    setTimeout(() => {
      const fresh = svc.get(t.id, { projectId: t.projectId })?.task;
      if (fresh && fresh.status === "review" && fresh.checksState === "pass" && fresh.landIntent !== "human") startScheduledPass(fresh, true);
    }, GREEN_START_DELAY_MS);
  }

  async function runScheduledPass(t: Task, card: ScheduledReviewCard): Promise<ScheduledReviewOutcome> {
    // A card with no delivery has no repository to read: its pass reads the thread only.
    const noDelivery = !card.deliveryCommit;
    const repo: string = noDelivery ? "" : ((await opts?.integrationRepo?.(t.id).catch(() => null)) ?? "");
    if (!noDelivery && !repo) return "unmeasured";
    const thread = () => svc.get(t.id, { projectId: t.projectId })?.comments ?? [];
    const commit = card.deliveryCommit ?? "";
    const marker = `Ripasso a orario su \`${commit.slice(0, 8)}\``;
    const doors = opts?.scheduledReviewDoors ?? {};
    const readPrBody = async (c: ScheduledReviewCard) => (c.deliveryBranch ? (doors.prBody ?? deliveryPrBody)(repo, c.deliveryBranch) : null);
    return reviewScheduled(card, {
      files: async (c) => (opts?.deliveryFiles ? opts.deliveryFiles(c.id, c.deliveryCommit!) : null),
      personPaths: (projectId) => readWorkflowRules(db, projectId).personPaths,
      inspect: doors.inspect ?? ((c, files, unitRanInCi) => inspectDelivery(repo, c.id, c.deliveryCommit!, files, { unitRanInCi })),
      falseMainClaims: doors.falseMainClaims ?? (async () => falseMainClaims(repo, deliveryClaimWords(thread()))),
      // Ancestry outlives a revert: only the whole work still there closes a card.
      onMain: doors.onMain ?? (async (c) => {
        const inside = await isOnMain(repo, c.deliveryCommit!);
        if (inside !== true) return inside;
        const work = await (opts?.workOnMain ?? workOnPublishedMain)(repo, c.deliveryCommit!);
        // Said in the thread: the table of outcomes is read by nobody who opens the card.
        const fresh = work === "gone" ? svc.get(c.id, { projectId: c.projectId })?.task : null;
        if (fresh?.status === "review" && !inCiPhase(fresh)) {
          svc.addComment({ taskId: c.id, author: "system", once: true, content: workTakenBackNote(c.deliveryCommit!) });
          broadcastToAll({ type: "task:updated", projectId: c.projectId, task: svc.get(c.id, { projectId: c.projectId })?.task ?? fresh });
        }
        return work === "there" ? true : work === "gone" ? "undone" : "unclear";
      }),
      outsideMain: doors.outsideMain ?? (async (c) => {
        if (!opts?.branchOutsideMain) return null;
        const outside = await opts.branchOutsideMain(repo, c.deliveryBranch!, c.deliveryCommit!);
        const fresh = outside ? svc.get(c.id, { projectId: c.projectId })?.task : null;
        if (outside && fresh?.status === "review" && !inCiPhase(fresh)) {
          svc.addComment({ taskId: c.id, author: "system", once: true, content: staysOpenNote(restReason(outside)) });
          broadcastToAll({ type: "task:updated", projectId: c.projectId, task: svc.get(c.id, { projectId: c.projectId })?.task ?? fresh });
        }
        return outside;
      }),
      bouncedBefore: (c) => earlierSendBack(thread(), marker, () => readPrBody(c)),
      // Every model judgment is counted against the day's cap (see `senseCallsToday`).
      sense: ((real: NonNullable<typeof doors.sense>) => (c: ScheduledReviewCard, files: readonly string[], o?: SenseOptions) => { recordSenseCall(); return real(c, files, o); })(doors.sense ?? (async (c, _files, o) => {
        // A card with no delivery has no diff: the reviewer reads the thread and the question only.
        const diff = c.deliveryCommit ? await deliveryDiff(repo, c.deliveryCommit) : "";
        if (diff === null) return { kind: "unmeasured", why: "the diff from the merge-base could not be read" };
        // A board that covers classes asks for the diff in pieces (`chunk`): the piece is what the reviewer sees.
        const shown = o?.chunk ? (splitDiff(diff)?.[o.chunk.index - 1] ?? null) : diff;
        if (shown === null) return { kind: "unmeasured", why: "the diff piece could not be cut" };
        const cwd = mkdtempSync(join(tmpdir(), "scheduled-review-"));
        try {
          const lines = thread().map((m) => `${commentAuthorLabel(m.author).kind}: ${m.content}`).join("\n\n");
          const nonce = newSenseNonce();
          const prBody = await readPrBody(c);
          const origin = cardRequestSources(db, t.id);
          const prompt = buildSensePrompt({ prBody, title: t.text, description: t.description ?? "", thread: lines, humanAsk: c.humanAsk ?? "", diff: shown, nonce, options: o, workDirs: cardWorkDirs(t.description), origin });
          // The writer is the card's own model, or the board's dispatch model when the card has none.
          let boardModel: string | null = null;
          try { const m = svc.getBoardSettings(t.projectId).dispatchModel; boardModel = m && m !== "auto" ? m : null; } catch { /* no board settings: the card's own model decides */ }
          const model = senseModelFor((t as { model?: string | null }).model ?? boardModel, readWorkflowRules(db, t.projectId).reviewerModels);
          const verdict = readCardVerdict(await (doors.runSense ?? runSense)(prompt, model, cwd, nonce), { origin: !!origin, originLost: cardOriginLost(db, t.id) });
          if (verdict.kind === "reject") return { ...verdict, mark: prMark(prBody) };
          // A diff cut by the prompt's limit was not seen whole: it can be bounced or handed to a person, never cleared.
          // With pieces (`chunk`) each one was seen whole, and the pass clears only when every piece is ok.
          return !o?.chunk && verdict.kind === "ok" && diffIsClipped(diff) ? { kind: "person", why: "the diff is larger than the reviewer can read whole" } : verdict;
        } finally { rmSync(cwd, { recursive: true, force: true }); }
      })),
      covers: (projectId) => reviewerCovers(projectId),
      diffChunks: doors.diffChunks ?? (async (c) => {
        const diff = await deliveryDiff(repo, c.deliveryCommit!);
        if (diff === null) return null;
        if (!diffIsClipped(diff)) return 1;
        return splitDiff(diff)?.length ?? 0;
      }),
      thread: async () => threadLinesOf(thread()),
      record: (entry) => {
        try { db.run("INSERT INTO scheduled_review_outcomes (task_id, commit_sha, outcome, reason, at) VALUES (?, ?, ?, ?, ?)", [entry.taskId, entry.commit, entry.outcome, entry.reason, entry.at]); }
        catch (err) { console.warn(`[scheduled-review] ${entry.taskId.slice(0, 8)} esito non scritto in tabella:`, err); }
      },
      prCi: async (c) => {
        const ci = await readReviewCi({ repo, branch: c.deliveryBranch!, commit: c.deliveryCommit!, since: c.reviewAt, now: Date.now(), run: opts?.reviewCiRun ?? spawnCapped });
        const content = ci.kind === "expired" ? reviewCiExpiredNote(ci.why) : ci.kind === "unread" ? REVIEW_CI_UNREAD_NOTE : null;
        if (content) svc.addComment({ taskId: c.id, author: "system", kind: "service", content, replaces: REVIEW_CI_NOTE_PREFIX, once: true });
        return ci;
      },
      turnIsLive: () => cardTurnIsLive(t),
      decidedSince: (c) => { const f = svc.get(c.id, { projectId: c.projectId })?.task; return !f || f.status !== "review" || inCiPhase(f); },
      bounce: (c, why) => ciPhase.bounceWithReason(c.projectId, c.id, why, { as: "scheduled" }),
      roundsSpent: (c) => cappedOut(c.id),
      // Left to a person on this very commit: no more model calls until they speak, which resets the rounds.
      leftAtCap: (c) => cappedOut(c.id) && !!c.deliveryCommit
        && (db.query("SELECT ai_review_person_commit AS at FROM tasks WHERE id = ?").get(c.id) as { at?: string | null } | null)?.at === c.deliveryCommit,
      sayCapped: (c, why) => {
        const head = `${REVIEW_CAPPED_NOTE} \`${(c.deliveryCommit ?? "").slice(0, 8)}\``;
        svc.addComment({ taskId: c.id, author: "system", kind: "service", content: `${head}: i rimandi automatici sono finiti, serve una persona. Motivo: ${why}`, replaces: head, once: true });
      },
      // The question stays on the card until the send-back happened: the review decision clears it, a refusal leaves it with the person.
      answer: (c, text) => ciPhase.bounceWithReason(c.projectId, c.id, `${REVIEWER_ANSWER_NOTE}: ${text}`, { as: "answer" }),
      close: (c, proof) => {
        const got = svc.get(c.id, { projectId: c.projectId });
        if (!got) return false;
        const row = db.query("SELECT archived FROM tasks WHERE id = ?").get(c.id) as { archived?: number } | null;
        // The same verdict the land asks, with the review's row already in the bar: a person who spoke, a question, open steps still hold.
        const verdict = autoLandVerdict({ ...withOwners(got.task), archived: !!row?.archived } as Parameters<typeof autoLandVerdict>[0], autoLandBoard(c.projectId), got.comments);
        if (!verdict.ok) return false;
        try {
          svc.addComment({ taskId: c.id, author: "system", kind: "service", content: `Chiusa dal ripasso a orario senza land: ${proof}.` });
          const done = svc.reviewDecision({ taskId: c.id, by: "system", decision: "approve", projectId: c.projectId });
          broadcastToAll({ type: "task:updated", projectId: c.projectId, task: done });
          return true;
        } catch { return false; }
      },
      closeWithProof: (c, proof) => {
        const got = svc.get(c.id, { projectId: c.projectId });
        if (!got || got.task.status !== "review") return false;
        const row = db.query("SELECT archived FROM tasks WHERE id = ?").get(c.id) as { archived?: number } | null;
        // Read again at the moment of closing: a person who spoke since the pass read the thread, a question, an archived card, still hold.
        const owners = withOwners(got.task);
        if (owners.held || owners.owners.approval === "ai_ask" || got.task.autoMergeIntent === "no") return false;
        if (row?.archived || (got.task.humanAsk ?? "").trim() || personSpokeSinceReview(got.task.reviewAt ?? null, got.comments)) return false;
        try {
          svc.addComment({ taskId: c.id, author: "system", kind: "service", content: `Chiusa dal ripasso a orario senza land: la card non ha un commit e nel thread c'è la prova (${proof}).` });
          const done = svc.reviewDecision({ taskId: c.id, by: "system", decision: "approve", projectId: c.projectId });
          broadcastToAll({ type: "task:updated", projectId: c.projectId, task: done });
          return true;
        } catch { return false; }
      },
      clear: (c, note) => {
        const fresh = svc.get(c.id, { projectId: c.projectId })?.task;
        if (!fresh || fresh.status !== "review") return;
        const cmd = scheduledReviewCmd(c.deliveryCommit!);
        const row: CheckRun = { name: "Revisione a orario", cmd, ok: true, code: 0, ms: 0, timedOut: false, tail: note.slice(0, MAX_SENSE_TEXT) };
        const runs = [...(fresh.checks ?? []).filter((r) => !r.cmd.startsWith(SCHEDULED_REVIEW_PREFIX)), row];
        const updated = svc.recordChecks({ taskId: c.id, state: fresh.checksState, commit: fresh.checksCommit, runs });
        broadcastToAll({ type: "task:updated", projectId: c.projectId, task: updated });
      },
      land: async (c) => (await autoLander.tryLand(c.projectId, c.id, { quiet: true })) !== "refused",
      stamp: (c, at) => { db.run("UPDATE tasks SET ai_review_reminded_at = ? WHERE id = ?", [at, c.id]); },
      log: (line) => console.warn(line),
    });
  }

  /** Questions already sorted (card id to question text): a person's verdict is not asked of the model again every sweep. */
  const sortedAsks = new Map<string, string>();
  /**
   * Cards the sweep already read in full and found nothing to bounce (card id to the row fingerprint at that time).
   * `svc.get` loads every comment of the thread, which is what held the event loop for seconds on a board with many
   * review cards; a card whose row did not change since (`addComment` bumps `updated_at`) is not read again.
   */
  const readWithoutBounce = new Map<string, string>();
  const askFingerprint = (t: Task): string => [t.updatedAt, t.reviewAt, t.humanAsk, t.humanAskClass].join("\u0001");
  /** Hand the turn back to the event loop (a resolved await is a microtask and never lets timers or I/O run). */
  const yieldToLoop = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

  /**
   * A card in review whose open question is a technical choice goes back to its agent with "decide, with your
   * recommendation": it is not a card that waits for a person. True when it left review.
   */
  async function bounceTechnicalAsk(t: Task): Promise<boolean> {
    if (cardTurnIsLive(t)) return false;
    const fingerprint = askFingerprint(t);
    if (readWithoutBounce.get(t.id) === fingerprint) return false;
    const got = svc.get(t.id, { projectId: t.projectId });
    if (!got) return false;
    // Every early return below depends only on the row and its thread, which the fingerprint covers.
    readWithoutBounce.set(t.id, fingerprint);
    const lastAgent = [...got.comments].reverse().find((c) => isAgentAuthor(c.author) && c.kind === "comment");
    const question = openQuestionOf(t.humanAsk, lastAgent?.content);
    if (!question || sortedAsks.get(t.id) === question) return false;
    // Only a question the server saw an agent write is judged: the automatic review's line, the server's notes and
    // old rows without an origin wait for a person (14/12: a sight-ok hold bounced back to the agent). By origin, not words.
    const by = (db.prepare("SELECT human_ask_by FROM tasks WHERE id = ?").get(t.id) as { human_ask_by: string | null } | null)?.human_ask_by;
    if (!askIsAgentsOwn(t.humanAsk, by)) return false;
    // A person who wrote after the question is answering it, whatever its kind.
    if (personSpokeSinceReview(got.task.reviewAt ?? null, got.comments)) return false;
    sortedAsks.set(t.id, question);
    if (got.comments.filter((c) => c.content.startsWith(TECHNICAL_ASK_NOTE)).length >= MAX_TECHNICAL_BOUNCES) return false;
    if ((await classifyAsk(question, t.humanAskClass)) !== "agent") return false;
    readWithoutBounce.delete(t.id);
    console.warn(`[review-sweep] ${t.id.slice(0, 8)}: domanda tecnica, torna all'agente`);
    return ciPhase.bounceWithReason(t.projectId, t.id, technicalAskNote(question), { as: "answer" });
  }

  /**
   * A person resolving or fixing by hand pushes to the branch and tells nobody: a delivery waiting on them is
   * read again at every round. True when the head moved and the delivery was captured anew.
   */
  async function rereadPersonsBranch(t: Task): Promise<boolean> {
    if (!opts?.integrationRepo || !t.deliveryBranch || !t.deliveryCommit || !deliveryWaitsOnPerson(db, t.id, t.deliveryCommit)) return false;
    const repo = await opts.integrationRepo(t.id);
    const head = repo ? await syncBranchHead(repo, t.deliveryBranch, t.deliveryCommit) : undefined;
    if (!head || sameCommitPrefix(head, t.deliveryCommit) || !await capturaConsegna(t.id)) return false;
    const fresh = svc.get(t.id)?.task;
    if (!fresh || fresh.deliveryCommit === t.deliveryCommit) return false;
    broadcastToAll({ type: "task:updated", projectId: fresh.projectId, task: fresh });
    return true;
  }

  /** Every review card gets the verdict again: a timer lost to a reload strands nothing. */
  async function sweepAutoLand(): Promise<number> {
    let asked = 0;
    await ciPhase.sweepAfterLand(); // the `after` queue lives in memory (marks back in) and main's own CI is looked at
    await reviewSignals.refreshRedMains(async (projectId) => await mainRedOf(projectId) !== null);
    const rows = svc.list({ scope: "all", status: "review", rootsOnly: true });
    const inReview = new Set(rows.map((t) => t.id));
    autoLander.forgetExcept(inReview);
    // Same as the stale-base streak: a card back in review after hours starts a fresh wait, not one past the cap.
    waitStall.keepOnly(inReview);
    unreadStall.keepOnly(inReview);
    for (const id of unreadLands) if (!inReview.has(id)) unreadLands.delete(id);
    for (const id of readWithoutBounce.keys()) if (!inReview.has(id)) readWithoutBounce.delete(id);
    // Arrival order, not `svc.list`'s own `updated_at DESC` (reviewer
    // feedback 27/11): a person who already said "land it" still goes first
    // within that stable order, ahead of cards nobody has looked at yet.
    const ordered = orderForSweep(rows);
    for (const t of ordered) {
      // One card per turn of the loop: the whole sweep used to run as a single block (`await` of settled work only
      // yields microtasks), holding timers, requests and sockets for seconds on a board with many review cards.
      await yieldToLoop();
      // "I'll take it": nothing automatic touches the card (KANBAN-RECON-04).
      if (isHeld(db, t.id)) continue;
      if (!cardTurnIsLive(t) && await rereadPersonsBranch(t).catch(() => false)) continue;
      // A new delivery: the earlier yes and the pull request are settled before anything lands it.
      // With the merge switch off («no») nothing lands, and a conflict is still the AI's: its redelivery is settled too.
      const settles = !cardTurnIsLive(t) && !svc.agentBarred(t.id)
        && (!deliveryWaitsOnPerson(db, t.id, t.deliveryCommit ?? "") || (t.autoMergeIntent === "no" && cardOwners(db, t.id, false).conflict !== "person"));
      if (settles && await conflictStep.settle(t.id).catch(() => false)) continue;
      // A card the bounce cap handed to a person is left alone: no bounce, no pass, no land, unless a person asked to land it since.
      // Read from the row: the list carries a preview of the description.
      if (t.landIntent !== "human" && isHeldByBounceCap((db.query("SELECT description FROM tasks WHERE id = ?").get(t.id) as { description?: string | null } | null)?.description)) continue;
      if (await bounceTechnicalAsk(t).catch(() => false)) continue;
      // A red that arrived after the delivery (a node's bar, a CI row that settled late) goes back to its agent here.
      if (t.checksState === "fail") {
        if (await bounceRed(t.projectId, t.id)) continue;
        // A red that is not about the delivered commit is history: the commit itself gets measured below.
        if (!unmeasuredInReview(t)) continue;
      }
      // EMPTY CI runs are asked to run again (re-reading a dead run gives nothing). `svc.list` drops
      // `checks_json`, so the card is re-read with `svc.get` before `ciVerdictMissing` can say anything.
      if (t.checksState === "unknown") {
        const full = svc.get(t.id, { projectId: t.projectId })?.task;
        if (full && ciVerdictMissing(full)) await askCiToRunAgain(full);
      }
      // A board that covers classes judges a card its bar says nothing about (no bar declared, or nothing delivered) by sense alone.
      if (coveredWithoutBar(t)) {
        if (scheduledMinutes(t.projectId) > 0 && !cardTurnIsLive(t)) startScheduledPass(t);
        if (!t.deliveryCommit) continue;
      }
      // A decided land is asked before the measure: GitHub runs no CI on a conflicting pull request, so it may never end.
      if (t.landIntent && !cardTurnIsLive(t) && await probeConflict(t)) continue;
      // Several measures at once, up to the checks gate's own cap: a measure lasts as long as its CI.
      if (unmeasuredInReview(t) && !coveredWithoutBar(t)) {
        // Already running, or queued in the node meter (measured as soon as a slot frees up): not a queue for it.
        if (reviewSweep.isMeasuring(t.id) || nodeMeter.isMeasuring(t.id) || nodeMeter.isQueued(t.id)) continue;
        if (reviewSweep.hasFreeSlot() && !cardTurnIsLive(t)) {
          void remeasureInReview(t).catch((err) => console.warn(`[review-sweep] ${t.id.slice(0, 8)}: misura fallita:`, err));
        }
        continue;
      }
      if (!t.landIntent && t.checksState === "pass" && !cardTurnIsLive(t) && await probeConflict(t)) continue;
      // The CI phase lives in memory: a card that carries a person's decision and is in no queue is put
      // back (`returnToCiPhase` checks it again); an automatic decision goes through the automatic land below.
      if (t.landIntent === "human") {
        // The reminder of a land waiting for git stays until that land is queued: a sweep that cannot ask it
        // (a question, a measure running, the card already in the CI phase's line) leaves it for the next one.
        const direct = unreadLands.has(t.id) ? () => { unreadLands.delete(t.id); enqueueLand(t.projectId, t.id); } : undefined;
        if (!ciPhase.pending(t.projectId).includes(t.id) && (await ciPhase.returnToCiPhase(t.projectId, t.id, direct)) === "ci") unreadLands.delete(t.id);
        continue;
      }
      // The reviewer's clearing row is what lets the automatic land's verdict say yes, with the label or without.
      const reviewOn = reviewerRuns(t.projectId);
      if (t.checksState === "pass") startScheduledPass(t);
      if (!(reviewOn || sightDelegatedNow(svc, t.projectId, t.id) ? t.checksState === "pass" : t.labels.some((l) => l.label === "invisibile") && t.checksState === "pass")) {
        // Judged fit by the reviewer, yet not a delivery that lands alone: a person's turn.
        // The row's bar only: reading the whole card here would load every thread of the column.
        if (t.checksState === "pass" && t.deliveryCommit && reviewerCleared(t.id, t.deliveryCommit)) leftToPerson(t.id, t.deliveryCommit);
        continue;
      }
      asked += 1;
      await autoLander.tryLand(t.projectId, t.id, { quiet: true });
    }
    return asked;
  }
  /**
   * A land that was decided and did not reach main, asked again. Never straight into `enqueueLand`: with
   * no recheck the CI phase reads it as a person's decision, and an automatic one would skip its checks.
   */
  async function relaunchLand(projectId: string, taskId: string): Promise<void> {
    const t = svc.get(taskId, { projectId })?.task;
    if (!t?.landIntent) throw new Error("nobody asked for this land");
    if (t.autoMergeIntent === "no") throw new Error("this card waits for a person's approval");
    if (t.landIntent === "auto") {
      autoLander.forget(taskId); // the same commit is offered once, unless its land fell
      if (await autoLander.tryLand(projectId, taskId) === "refused") throw new Error("the automatic land refused it");
      return;
    }
    if (await ciPhase.returnToCiPhase(projectId, taskId, () => { enqueueLand(projectId, taskId); }) === "no") {
      throw new Error("the approved land cannot go on as the card stands");
    }
  }
  try {
    opts?.onAutoLand?.({ measureNodeDelivery: (taskId) => nodeMeter.measure(taskId), measureNodeDeliveryBeforeReview: (taskId, measureOpts) => nodeMeter.measureBeforeReview(taskId, measureOpts), sweepAutoLand, startScheduledPassOnGreen, relaunchLand, returnConflict, autoLandIsWaiting: (taskId) => autoLander.isWaiting(taskId), reviewBounce: (projectId, taskId, why) => ciPhase.bounceWithReason(projectId, taskId, why, { as: "no-outcome" }), tryAutoLand: (projectId, taskId) => autoLander.tryLand(projectId, taskId) });
  } catch { /* the host wiring is best-effort */ }

  /**
   * REACHING DONE IS NOT PRESSING "LANDA": the board has a switch, and it has
   * to be read.
   *
   * Every entry into Done of a card carrying a delivery branch queued a merge
   * into main. Not just approval: the drag and the "Sposta in" menu too, two
   * gestures nobody performs in order to merge. The comment next to it claimed
   * the board had already decided this via `dispatchAutoMerge`, but on this
   * path nobody read that field. Measured on 13/08 against the live board db:
   * of the 137 "Mergiato su main" notes, 8 sit on boards whose switch is off
   * today (cifra, armonia-site, quadra, and one board with no settings row at
   * all, which defaults to off). Historical rows cannot prove what the switch
   * said at the time, which is why the count is stated as what it is and no
   * more; the structural fact needs no count, and a grep gives it: outside this
   * function `dispatchAutoMerge` had exactly one production reader, the
   * worktree GC.
   *
   * Off ⇒ no merge, and the card SAYS SO: a mute closure with the code still on
   * the branch is exactly the 10/08 fault in its silent form. The explicit
   * "Landa su main" button still goes through `enqueueLand` directly: that one
   * is a person's choice, not a side effect.
   */
  function enqueueLandOnDone(projectId: string, taskId: string, branch: string): LandingTicket | null {
    let autoMergeOn = true;
    // Failing to read the settings must not merge "because we did not know":
    // the careful direction is to NOT touch main.
    try { autoMergeOn = svc.getBoardSettings(projectId).dispatchAutoMerge; }
    catch (err) { console.warn("[land] board settings unreadable for", projectId, err); autoMergeOn = false; }
    if (autoMergeOn) return enqueueLand(projectId, taskId);
    try {
      svc.addComment({
        taskId, author: "system",
        content:
          // The note quotes the switch by the words printed next to it
          // (`board.settings.autoMerge` in client/src/lib/i18n.ts) and the
          // button by the words printed on it (`board.action.land`, the single
          // action table): a note that names a control the reader cannot find is
          // a note that gets ignored. Both are pinned by a test in
          // server/routes/tasks.test.ts, so renaming either label there fails
          // here rather than quietly drifting.
          "Chiusa SENZA fondere: il merge automatico è spento per questa board " +
          `(impostazioni della board, «Fondi su main quando la card arriva in Done»). Il lavoro resta sul branch \`${branch}\`. ` +
          "Per portarlo su main premi «Landa su main» sulla card, oppure fondilo a mano: " +
          `\`git merge --no-ff ${branch}\`.`,
      });
    } catch (err) { console.warn("[land] skipped-merge note not written for", taskId, err); }
    // THE NOTE HAS TO REACH THE CARD THAT IS OPEN RIGHT NOW. The PATCH handler
    // that called us already broadcast `task:updated` with the task as it was
    // BEFORE this comment, and `addComment` bumps `updated_at` precisely so a
    // live client refetches the thread (Card.tsx keys its comment effect on
    // `task.updatedAt`). Without a second broadcast the note exists only in the
    // db: a closure that looks exactly as mute as the one this whole function
    // exists to stop. Every other `addComment` in this file re-emits.
    const noted = svc.get(taskId, { projectId })?.task;
    if (noted) broadcastToAll({ type: "task:updated", projectId, task: noted });
    // AND THE WAY OUT THE NOTE NAMES HAS TO EXIST. "Landa su main" on a `done`
    // card is drawn by ONE surface: the "chiuso ma non su main" banner, behind
    // `landingState === 'unlanded'` — and `recordDelivery` blanks that column,
    // so it sits at NULL until the periodic audit runs, up to 30 minutes later
    // (LANDING_AUDIT_INTERVAL_MS). A note that names a button which is not
    // there for half an hour hands out a chore instead of a way out, which is
    // the exact defect the banner was built to close.
    //
    // So ASK, don't assert: "ask" makes the audit compute the verdict from the
    // repo now. Claiming `unlanded` outright would be a guess (the branch may
    // already be in main by someone else's hand), and a guess written as a
    // witnessed fact is how `landing_state` lied before.
    void (async () => {
      try { await opts?.stampLanding?.(taskId, "ask"); } catch { /* the verdict is best-effort: it must not break the close */ }
      const stamped = svc.get(taskId, { projectId })?.task;
      if (stamped) broadcastToAll({ type: "task:updated", projectId, task: stamped });
    })();
    return null;
  }

  /**
   * «Il commit di fusione è su main?» — con la prova che manca trattata come un
   * no, mai come un sì. Una verifica che esplode (`throw`) o che non esiste su
   * questo host non è un'assoluzione: vale `null`, cioè «non lo so», e da lì il
   * verdetto non può diventare `landed`.
   */
  async function landProof(repoPath: string, commit: string): Promise<boolean | null> {
    if (!opts?.confirmLandedOnMain) return null;
    try { return await opts.confirmLandedOnMain(repoPath, commit); }
    catch (err) { console.warn("[land] verifica su main fallita per", commit, err); return null; }
  }

  /**
   * «NON C'ERA NIENTE DA ATTERRARE» NON È UNA CHIUSURA, ed è la sola regola che
   * tiene: solo un merge CONFERMATO su main toglie una card da review. Un land
   * senza ramo, o su un ramo che non porta commit che main non abbia, non ha
   * portato niente da nessuna parte — magari il lavoro è già di là per mano di
   * qualcun altro, magari non è mai esistito. Le due cose si distinguono
   * guardando, e a guardare è l'umano: la card resta dov'è con scritto perché.
   *
   * Chiuderla qui sarebbe di nuovo far dire allo stato una cosa che nessuno ha
   * visto — il difetto del 13/08 con un'altra maschera. Su una card già chiusa
   * (il land partito dal trascinamento in Done) non c'è niente da spiegare.
   */
  function explainNothingToLand(projectId: string, taskId: string, reason: string): void {
    const cur = svc.get(taskId, { projectId })?.task;
    if (!cur || cur.status !== "review") return;
    try {
      svc.addComment({
        taskId, author: "system",
        content:
          `${NOTHING_TO_LAND_HEAD} ${reason}${judgedCommitTag(svc.get(taskId, { projectId })?.task.deliveryCommit)}. Non è stato fuso niente, quindi la card resta in review. ` +
          "Se il lavoro è già su main (o non ce n'era), approvala tu; altrimenti guarda il ramo e rilancia «Landa su main».",
      });
      const fresh = svc.get(taskId, { projectId })?.task;
      if (fresh) broadcastToAll({ type: "task:updated", projectId, task: fresh });
    } catch (err) { console.warn(`[land] nota «niente da atterrare» non scritta per ${taskId}:`, err); }
  }

  /** The automatic close of an empty delivery needs the reviewer's word, and nothing that keeps the card for a person. */
  function reviewerMayClose(projectId: string, taskId: string): boolean {
    const got = svc.get(taskId, { projectId });
    if (!got || !mergeVerdictStands(got)) return false;
    const card = withOwners(got.task);
    if (card.held || card.owners.approval !== "ai" || card.autoMergeIntent === "no") return false;
    return !(card.humanAsk ?? "").trim() && !personSpokeSinceReview(card.reviewAt ?? null, got.comments);
  }

  const nothingToLand = createNothingToLand({ svc, broadcastToAll, opts, explain: explainNothingToLand, reviewerMayClose });

  const repairsMainCi = repairsMainCiIn(db);
  const unmeasuredStop = createUnmeasuredStop({ svc, boardCiMode: ciPhase.boardCiMode, repairsMainCi });
  const holdDoneForSilentCi = createSilentDoneHold({ svc, boardCiMode: ciPhase.boardCiMode, repairsMainCi, alreadyLanded: (t) => landedOnMain(db, t as Task) });

  /** A land waits while the CI of main is red, unless the card is the one repairing it. */
  async function redMainStop(projectId: string, taskId: string): Promise<string | null> {
    return repairsMainCi(taskId) ? null : mainRedOf(projectId);
  }
  async function mainRedOf(projectId: string): Promise<string | null> {
    const port = await opts?.mainCiPort?.(projectId);
    const stop = port ? await mainRedStop(port) : null;
    reviewSignals.noteMain(projectId, stop !== null);
    return stop;
  }

  async function landTask(projectId: string, taskId: string, landOpts?: LandRunOpts): Promise<LandOutcomeResult | void> {
    const autoMerge = opts?.autoMerge;
    if (!autoMerge) {
      svc.addComment({ taskId, author: "system", content: "Landing non disponibile: merge automatico non configurato per questo host." });
      const t = svc.get(taskId, { projectId })?.task;
      if (t) broadcastToAll({ type: "task:updated", projectId, task: t });
      // Il MOTIVO sul ticket, non la frase per una persona: quella e' il commento
      // qui sopra, e resta italiana. Questo campo esce solo da GET .../land, dove
      // lo legge chi diagnostica, ed e' inglese come gli altri esiti di questa
      // rotta ("task not found", "workspace not configured").
      return { outcome: "skipped", reason: "auto-merge not configured on this host" };
    }
    const task = svc.get(taskId, { projectId })?.task;
    // La card è sparita fra il click e il suo turno in coda (archiviata, spostata
    // di board). Non è un esito da nascondere: `throw` lo porta sul ticket, che è
    // l'unico posto dove chi ha chiesto il land può ancora leggerlo.
    if (!task) throw new Error(`task ${taskId} non trovato su questa board: land annullato`);
    // A card a land already WITNESSED on main has nothing left to land: a second approval or
    // the land button answers that, and asks neither git nor GitHub again (9bffca9a loop, 13/12).
    if (task.status === "done" && landedOnMain(db, task)) return { outcome: "landed", reason: "already landed: witnessed on main" };
    // The automatic land's verdict is asked again INSIDE `tryMerge` (`beforeMerge`), not here.
    // Backstop for every caller (auto-lander, board action, queue replay): a UI card with no person's
    // sight-ok never merges, whatever door asked.
    const sightHold = await sightOkHoldOf(svc.get(taskId, { projectId }), taskId, opts?.deliveryFiles, sightDelegationFor(svc, projectId, taskId));
    if (sightHold) throw new Error(`visual_ok_missing: ${sightHold}`);
    const toMerge = task.deliveryCommit ?? null;
    // A FAILED LAND DOES NOT REOPEN A CARD A PERSON OR THE COORDINATOR CLOSED.
    //
    // The two retraction branches below (`conflict`, `skipped`) pull a `done`
    // card OUT of `done` on a failed land, and they do it with `actor:
    // "human"` precisely to walk around the "no agent reopens a human-closed
    // card" gate in `update()` — on purpose, because most retractions are on
    // cards an AGENT (or the auto-land sweep) closed. But the same door
    // reopens a card a PERSON closed on purpose just as easily, and the land
    // failing is not evidence that their decision was wrong: card 7ce15e25
    // ("Studio software…"), closed by a human on 10/11 and pulled back into
    // Review the moment its (stale) delivery branch failed to land.
    //
    // `landingState` still gets written below (unconditionally, from
    // `res.status`/`res.code`), so a human-closed card whose land fails still
    // shows the existing "not on main" band on the done card
    // (`showsLandingDebt`/`task-not-landed-banner`) with its own "Landa su
    // main" button — the fix stays reachable, the closed decision does not
    // get reverted to reach it.
    const closedByHuman = closedOnPurpose(task);
    // ALREADY ON MAIN BEATS THE UNMEASURED-DELIVERY GATE. `unmeasuredStop` below
    // exists for a delivery nobody has run the bar on — but a commit that is
    // ALREADY an ancestor of the published main (another session's land, a PR
    // merged by hand, a GC's `merge task <id>`) has nothing left to land, so
    // there is nothing left to measure either: card 1178675b, 26/11, stuck in
    // review re-offering a land every 10 minutes for a commit the PR had
    // already merged hours earlier.
    // A squashed pull request is the same proof by another witness: main holds none of the
    // branch's commits, the branch may be gone, and without this the land answered "nothing to
    // land, approve it yourself" and the approval asked the same land again (9bffca9a, 13/12).
    const alreadyLanded = toMerge ? await settleIfAlreadyLanded(
      { db, svc, opts, autoMerge, broadcastToAll, dispatcher, cutLiveTurn, reapAfterLand,
        waitForGit: (p, id) => waitForGit(p, id, !!landOpts?.recheck) }, projectId, taskId, toMerge) : null;
    if (alreadyLanded) return alreadyLanded;
    // Every path stops here, the manual land included: the hook below only runs for the automatic one.
    const unmeasured = unmeasuredStop(projectId, taskId, landOpts?.force === true);
    if (unmeasured) {
      // A measure in flight is not a refusal: there is a verdict coming on this exact commit, and the
      // card keeps whatever landIntent it already has, so it lands by itself the moment the bar turns
      // (the sweep's own `running` guard on a `landIntent` card, `ciPhase.returnToCiPhase`).
      const stillMeasuring = unmeasured === CHECKS_RUNNING_STOP;
      // Same WAIT, other sentence: nothing is turning, the CI has to answer (the sweep measures it
      // again and asks the zero-job runs of this commit to run again), and the decision is kept.
      const noCiVerdict = unmeasured === CHECKS_NO_CI_VERDICT_STOP;
      const neverMeasured = unmeasured === CHECKS_NEVER_MEASURED_STOP;
      const neverTask = neverMeasured ? svc.get(taskId, { projectId })?.task : undefined;
      // A delivery that reached review with no bar is not refused: the bar is queued on its commit
      // and the decision to land is kept, so the card lands by itself once the bar answers green.
      // Only a really queued bar waits: a card with a question for a person or no branch queues nothing (#3540).
      const queuedTask = neverTask && unmeasuredInReview(neverTask) ? neverTask : undefined;
      const notQueuedWhy = neverTask && !queuedTask ? barNotQueuedWhy(neverTask) : null;
      if (queuedTask) {
        try { svc.setLandIntent({ taskId, who: "human" }); } catch { /* the measure is what matters */ }
        void remeasureInReview(queuedTask).catch((err) => console.warn(`[land] misura accodata fallita per ${taskId}:`, err));
      }
      try {
        svc.addComment({
          taskId, author: "system", kind: "service",
          ...(noCiVerdict ? { replaces: "CI senza verdetto su" } : {}),
          // One refusal line per commit and reason: the same sentence is not written again.
          ...(!stillMeasuring && !noCiVerdict ? { once: true } : {}),
          content: stillMeasuring
            ? "Misura in corso: atterra da sola quando finisce verde."
            : neverMeasured && queuedTask
              ? "La consegna non aveva nessun check: ho accodato la barra sul suo commit. Niente è stato fuso; atterra da sola appena la barra è verde."
              : noCiVerdict
              ? ciNoVerdictLandNote()
              : `Land rifiutato prima del merge: ${unmeasured}${notQueuedWhy ? ` (${notQueuedWhy})` : ""}. La card resta in review.`,
        });
        const fresh = svc.get(taskId, { projectId })?.task;
        if (fresh) broadcastToAll({ type: "task:updated", projectId, task: fresh });
      } catch (err) { console.warn(`[land] nota di rifiuto non scritta per ${taskId}:`, err); }
      // A wait is not a refusal: a "skipped" here cleared card 654356a5's land intent (13/12), its PR sat a draft.
      const waits = stillMeasuring || noCiVerdict || (neverMeasured && !!queuedTask);
      // ...but not forever: after `landWaitCapMs` (3 hours) with no verdict, a person (`land-stall.ts`).
      const wait = waitStall.round(taskId, waits);
      if (!wait.retry) {
        handToPerson(projectId, taskId, `il land aspetta un verdetto della barra dalle ${clock(wait.since)} (${wait.rounds} giri) e non arriva: ${unmeasured}`);
        return { outcome: "skipped", reason: unmeasured };
      }
      return { outcome: waits ? "waiting" : "skipped", reason: notQueuedWhy ? `${unmeasured}: ${notQueuedWhy}` : unmeasured };
    }
    waitStall.round(taskId, false);
    try {
      const recheck = landOpts?.recheck;
      const res = await autoMerge.tryMerge(taskId, task.text, {
        branch: task.deliveryBranch ?? null,
        commit: toMerge,
        ...(landOpts?.noRealign ? { noRealign: true } : {}),
        // Only passed when there is something to check, so the old tryMerge contract holds.
        beforeMerge: async (sha: string) => {
          // The repair card of a red main is the one land that must go through.
          const stop = await redMainStop(projectId, taskId).catch(() => null);
          if (stop) return stop;
          return recheck ? recheck(sha).catch((err) => `the recheck failed: ${String(err)}`) : null;
        },
      });
      if (res.status === "skipped" && res.code === "work-unclear") return waitForGit(projectId, taskId, !!recheck);
      // The automatic land stopped itself right before the merge (nobody pressed "Landa", so no "Land NON riuscito").
      if (res.status === "skipped" && res.code === "auto-land-stopped") {
        try {
          svc.addComment({
            taskId, author: "system", kind: "service", content: `L'atterraggio automatico si è fermato prima del merge: ${res.reason}. La card resta in review: su un commit nuovo con la barra verde l'atterraggio riparte da quello, altrimenti la chiude una persona.`,
          });
          const fresh = svc.get(taskId, { projectId })?.task;
          if (fresh) broadcastToAll({ type: "task:updated", projectId, task: fresh });
        } catch (err) { console.warn(`[land] nota di arresto non scritta per ${taskId}:`, err); }
        return { outcome: "skipped", reason: res.reason };
      }
      // The pull request's checks are still running and GitHub merges it at the verdict: the next sweep asks the
      // automatic land again, which finds the PR merged and fast-forwards. Without this the commit stays "already offered".
      if (res.status === "skipped" && res.code === "pull-request-waiting-ci") autoLander.forget(taskId);
      // A land stopped on a stale base judged nothing: retried, up to a cap, then a person (`land-stall.ts`).
      const stale = autoLander.staleBaseRound(taskId, res.status === "skipped" && res.code === "base-unrefreshed");
      if (!stale.retry && res.status === "skipped") {
        handToPerson(projectId, taskId, `la macchina ${hostname()} non riesce ad aggiornare main dalle ${clock(stale.since)} (${stale.rounds} land di fila fermi): ${res.reason}`);
      }
      // Il ramo era vecchio e il land l'ha riportato al passo con main da sé: è
      // un commit che nessun umano ha fatto, quindi lo si dice — e per PRIMO,
      // perché è successo prima di tutto il resto.
      // ...and what that costs. What landed is C2 = merge(C, main), and the
      // checks - the local commands AND the two CI rows - measured C. Nobody
      // reads the CI of C2: the push, the draft and the poll loop all happened
      // once, on C, hours earlier (1,93 h in review on average, 32 lands in 7
      // days). So the note says which commit those verdicts describe, and
      // `checks_commit` stops naming a commit as if it were the one that landed.
      // Measured on 17/09: 22 of those 32 lands carry this line and only 4 also
      // warned that the land differed from the delivery - 18 said nothing.
      //
      // NOT a merge queue. Re-pushing C2 and re-reading its CI costs 15-40
      // minutes per land and is the owner's call, not this line's: what changes
      // here is only that the card stops claiming more than it measured.
      if (res.status === "merged" && res.realigned) {
        const before = svc.get(taskId, { projectId })?.task;
        const measured = before?.checksState && before.checksState !== "running"
          ? true
          : null;
        svc.addComment({
          taskId, author: "system", kind: "service",
          content: `Riallineato prima del land: ${res.realigned}.`
            + (measured ? ` ${realignedMeasuredNote(true)}` : ""),
        });
        try { svc.clearChecksCommit(taskId); } catch (err) { console.warn(`[land] checks_commit non azzerato per ${taskId}:`, err); }
      }
      // Ciò che è atterrato non era lo scatto approvato: chi ha cliccato «Landa»
      // deve leggerlo, altrimenti crede di aver pubblicato quello che ha visto.
      // Prima del «Mergiato»: la riga che spiega vale solo se si legge per prima.
      const drift = res.status === "merged" || res.status === "nothing" ? res.deliveryDrift : null;
      if (drift) {
        svc.addComment({ taskId, author: "system", content: `⚠️ Land ≠ consegna: ${drift}.` });
      }
      // ── SI CHIEDE A MAIN, non al merge ─────────────────────────────────────
      //
      // `git merge` uscito zero è un resoconto: dice che una fusione è riuscita,
      // non DOVE. Da qui in giù «merged» vale solo insieme alla prova, e la
      // prova è che il commit di fusione sia dentro l'integrazione.
      const proof = res.status === "merged" ? await landProof(res.repoPath, res.commit) : null;
      let pushFailure: string | null = null;
      if (res.status === "merged" && proof === false) {
        // Il caso che chiude questo difetto: la macchina crede di aver landato,
        // main dice di no. La card NON si chiude, il worktree NON si pota (è
        // l'unica copia del lavoro) e il verdetto dice il vero.
        const proofReason = `il merge e' uscito zero ma il commit ${res.commit} NON risulta su main in ${res.repoPath}`;
        svc.addComment({
          taskId, author: "system",
          content:
            `⚠️ Land NON confermato: il merge è uscito zero ma il commit \`${res.commit}\` NON risulta su main in \`${res.repoPath}\`. ` +
            "La card resta dov'è e il branch è stato conservato. Controlla su quale ramo è il checkout, poi rilancia «Landa su main».",
        });
        try { await opts?.stampLanding?.(taskId, "unlanded"); } catch { /* la spia non fa fallire il resto */ }
        const t = svc.get(taskId, { projectId })?.task;
        if (t) broadcastToAll({ type: "task:updated", projectId, task: t });
        return { outcome: "unlanded", reason: proofReason };
      }
      if (res.status === "merged") {
        if (proof === null) {
          svc.addComment({
            taskId, author: "system",
            content:
              "⚠️ Il merge è uscito zero ma non ho potuto RILEGGERE main per confermarlo: la card è chiusa, " +
              "il verdetto di atterraggio resta «non verificabile». Controlla a mano se il lavoro è su main.",
          });
        }
        svc.addComment({ taskId, author: "system", kind: "service", content: `Mergiato su main (commit ${res.commit}).` });
        // THIS is where the card's review life ends, not at the start of the
        // land: the preview is torn down once the merge is confirmed. Tearing it
        // down before attempting the merge took the live page away from the
        // reviewer even when the land then failed and the card came back to
        // them (idempotent).
        try { await opts?.teardownPreview?.(taskId); } catch { /* best-effort */ }
        // The OTHER side of the same defect. The land promoted to `done` only
        // when coming from `review` (`POST …/land` does that before calling
        // here): from every other state it merged and left the card where it
        // was. Measured on 11/08 on `4ec47331`: work on main (`a5f83e0e`), card
        // `in_progress` with the `working` chip, and an agent that spent a whole
        // turn redoing it. A successful merge is the strongest possible claim
        // that the work is finished: the status must say so, whatever state we
        // came from. Idempotent on cards already closed and still (the normal
        // case), so it adds no history rows to the path that already worked.
        const statusBeforeSettle = svc.get(taskId, { projectId })?.task.status;
        const closed = svc.settleLanded({ taskId, by: "system", reason: `landed: the code is on main (${res.commit})` });
        if (statusBeforeSettle !== "done" && closed?.status === "done") requestCardProcessStop(opts, taskId);
        // THE MERGE HAPPENED EVEN WHEN THE CARD DOES NOT CLOSE. `settleLanded`
        // refuses to close a parent that still has open steps (closing it would
        // make them unreachable: the feed is `rootsOnly`), and without this line
        // whoever clicked "Landa su main" would read "Mergiato su main" above a
        // card that stays in review, with no idea why. The steps are named: they
        // are the ones to close or archive before approving the card.
        if (closed && closed.status !== "done") {
          const aperti = (svc.get(taskId, { projectId })?.children ?? [])
            .filter((c) => c.status !== "done")
            .map((c) => `«${c.text}»`);
          if (aperti.length) {
            svc.addComment({
              taskId, author: "system",
              content:
                `Il lavoro è su main, ma la card NON si chiude: restano ${aperti.length} sottotask aperti (${aperti.join(", ")}). ` +
                "Chiudili o archiviali, poi approva questa card.",
            });
          }
        }
        // Whoever was WAITING on this card finds out here, no longer at
        // approval: this is now the door through which a landed card reaches
        // `done`.
        if (closed && closed.status === "done") dispatcher?.onBlockerDone(taskId);
        // ...and if an agent was still WORKING on that card, it gets stopped.
        // Closing the card removes it from the queue but does not cut the turn
        // already under way, and that is where the money goes: measured on
        // 11/08 on two consecutive lands, $5,64 (`4ec47331`) and $8,24
        // (`56677242`, stopped within a minute) spent redoing work that was
        // already on main. Not an edge case: it happened on two lands out of
        // two, and the bill grows with every land.
        //
        // AFTER `settleLanded`, never before: the end of the turn goes through
        // `onTurnEnd`, which RESUMES the agent on a card still `in_progress`.
        // Cutting before closing the card would make it start again.
        if (closed && cutLiveTurn(closed, "il lavoro di questa card è atterrato su main: il turno non serve più", "superseded")) {
          svc.addComment({
            taskId, author: "system",
            content: "Fermato l'agente che stava ancora lavorando su questa card: il suo lavoro è appena atterrato su main.",
          });
        }
        await reapAfterLand(taskId, "landed");
        // ── THEN TO ORIGIN. Until 10/11 nobody pushed here: the "release
        // pipeline" of the header comment did not exist, and 18 lands sat on
        // this disk only, their cards in Done. A failed push does not undo the
        // land, but it SAYS so: verdict `unpushed` and a line in the thread.
        if (proof === true) {
          try { opts?.releaseAfterLand?.(res.repoPath, res.commit); } catch { /* the release is not part of the land */ }
        }
        if (proof === true && opts?.pushMainAfterLand) {
          let push: { ok: true; pushed: number } | { ok: false; reason: string };
          try { push = await opts.pushMainAfterLand(res.repoPath); }
          catch (err) { push = { ok: false, reason: err instanceof Error ? err.message : String(err) }; }
          if (!push.ok) {
            pushFailure = push.reason;
            svc.addComment({
              taskId, author: "system",
              content:
                `⚠️ Su main in locale ma NON su origin: ${push.reason}. ` +
                "Il lavoro non è perso (è nel main di questa macchina); il controllo periodico ritenta il push, solo fast-forward, ogni 10 minuti.",
            });
          }
        }
        // The remote half of that same reap. Here, and not at the approval, for
        // the reason the whole land path is built on: the branch is finished only
        // once main has been RE-READ and confirms it. `proof === null` - the
        // merge exited zero and main could not be re-read - keeps the branch on
        // origin, because that is the one case where the comment above already
        // asks a person to go and look.
        //
        // `landed: res.branch` LEAVES THAT ONE PULL REQUEST ALONE, and this is
        // the whole reason the flag exists. `confirmLandedOnMain` re-reads the
        // LOCAL main (`server.ts`), and nothing in this server ever pushes main:
        // when the sweep runs, `origin/main` does not have the merge yet and a
        // person pushes it seconds to hours later. GitHub then marks that pull
        // request MERGED by itself - measured on #78, 17/09/2026, a minute after
        // the land. A `gh pr close` racing that push would stamp "Closed" on the
        // ~32 cards that land in a week instead. The card's OTHER branches, which
        // no push will ever merge, are closed here.
        //
        // NOT AWAITED, and that is the difference between housekeeping and a
        // stop-the-world. `landTask` runs inside `landings.enqueue`, ONE land at
        // a time per project, while this sweep is `gh pr list` + `git push
        // --delete` per branch with a 60 s cap each. On the live DB the worst
        // card carries 11 branches: with `gh` logged out or rate-limited an
        // awaited sweep turned a 3-minute queue into a 22-minute one for every
        // OTHER card waiting behind it, and 124 archived cards carry attempt
        // branches that never delivered, so those calls buy nothing at all.
        // Nothing downstream reads its result - the receipt it writes is its own
        // comment - and the two other doors (superseded approval, archive)
        // already call it exactly like this.
        if (proof === true) {
          void sweepRemoteDelivery(projectId, taskId, `Closed by the Topics board: the card landed on main as ${res.commit} from another branch, this one will not land.`,
            { cwd: res.repoPath, landed: res.branch })
            .catch((err) => console.warn(`[land] remote cleanup after a land failed for ${taskId}:`, err));
        }
        if (res.landedNotLive) {
          // Landed on main, but the shared checkout (the live server's cwd) is parked
          // on another branch — so the code is on main yet NOT running. Say it loudly:
          // rebuilding/relaunching off the shared checkout would build the WRONG branch,
          // so we skip those steps and tell the human exactly what to do to activate it.
          svc.addComment({
            taskId, author: "system",
            content: `⚠️ Landato su main ma NON ancora attivo: il server di produzione gira dal checkout fermo su '${res.checkoutBranch}', non su main. Per attivarlo riporta quel checkout su main (git switch main) oppure fai girare il server da un checkout dedicato su main.`,
          });
        } else if (await releaseLandedMain(svc, opts, taskId, res.repoPath, res.commit)) {
          // Release mode: the receipt is in the thread (`tasks-land-release.ts`).
        } else {
          // THE REBUILD IS FOR THE APP THIS SERVER SERVES, not for every repo
          // with a `client/` folder: a dancerooms land got "Client NON
          // servibile: manca dancerooms/public/index.html" on 2026-09-04.
          const servesFromHere = isServerRepo(res.repoPath);
          if (res.touchedClient && servesFromHere) {
            const t2 = svc.get(taskId, { projectId })?.task;
            if (t2) broadcastToAll({ type: "task:updated", projectId, task: t2 });
            const build = await autoMerge.buildClient(res.repoPath);
            svc.addComment({
              taskId, author: "system",
              // Riuscita ⇒ ricevuta; fallita ⇒ parola, perché chiede un comando
              // all'umano. Stessa regola dei checks: non conta chi scrive, conta
              // se cambia cosa fai.
              kind: build.code === 0 ? "service" : "comment",
              content: build.code === 0
                ? "Client ricostruito: la modifica è visibile (hard refresh se non appare)."
                : build.artifact
                  // A build can exit 0 and leave nothing behind: on 29/08
                  // `public/assets/` stayed empty and `index.html` was gone,
                  // while the card said "rebuilt". When the artifact is still
                  // not there after two attempts the card says so - what is
                  // broken is the thing people see.
                  ? `⚠️ Client NON servibile dopo due build: manca ${build.artifact}. L'app serve da \`public/\`: lancia \`bun run build:client\` e guarda l'errore.`
                  : `Build client fallita (exit ${build.code}). Lancia \`bun run build:client\` a mano.`,
            });
            if (build.code !== 0) console.error("[land] build:client failed for", taskId, build.artifact ?? build.stderr.slice(-2000));
          }
          if (res.touchedNative && servesFromHere) {
            svc.addComment({ taskId, author: "system", content: "Il landing tocca desktop-tauri/: per vederlo nel shell nativo serve un rebuild dell'app (cargo build + relaunch)." });
          }
          if (res.touchedServer && servesFromHere) {
            svc.addComment({ taskId, author: "system", kind: "service", content: "Il landing tocca il server: andrà live al prossimo reload del server (hot-reload watch attivo, o riavvio manuale)." });
          }
        }
      } else if (res.status === "nothing") {
        // "nothing" = the branch has no commits main lacks BY ANCESTRY. That is
        // the exact claim that cost us the `watching` phase — verify it against
        // the repo (content, not ancestry) before destroying anything.
        // The delivered commit is on main by CONTENT (another pull request squashed
        // the same files): `onMain` is the main commit that proves it, and that proof
        // is stronger than "the branch has no commits of its own".
        const onMain = res.onMain ?? null;
        // A branch delivered by a node has no checkout here: the land's own reading of the repo answers for it.
        const undone = !!res.undoneOnMain;
        const verifiedEmpty = !undone && (!!onMain || !!res.emptyAgainstMain || await nothingToLand.branchHasNoOwnCommits(taskId));
        await reapAfterLand(taskId, "nothing");
        const why = undone ? "il commit consegnato è entrato su main e poi è stato annullato" // allow-italian: reason on the card
          : onMain ? "il commit consegnato ha sui suoi file lo stesso contenuto di main" : "il ramo non porta commit che main non abbia"; // allow-italian: reason on the card
        nothingToLand.settle(projectId, taskId, why, {
          recheck: landOpts?.recheck, verifiedEmpty, signer: landOpts?.signer, landedOn: onMain?.commit,
        });
        if (onMain && svc.get(taskId, { projectId })?.task.status === "done") {
          // The twin pull request of a delivery that is already on main will not land: close it.
          void sweepRemoteDelivery(projectId, taskId, `Closed by the Topics board: the card's work is already on main as ${onMain.commit.slice(0, 10)}, this delivery is a duplicate.`,
            { cwd: onMain.repoPath })
            .catch((err) => console.warn(`[land] remote cleanup after a land failed for ${taskId}:`, err));
        }
      } else if (res.status === "conflict") {
        await landConflict({ projectId, taskId, res, toMerge, closedByHuman });
      } else if (res.status === "skipped" && res.code === "pull-request-waiting-ci") {
        // A land in progress, not a failure: no stage change, no human_ask. The next sweep resumes it.
        // The one note: the land put the pull request back in the merge queue after GitHub threw it out.
        // The wait itself is said too, once per reason: the same line on every sweep would bury the thread (card bab67915).
        for (const line of [res.note, `Land in attesa: ${res.reason}`]) {
          if (!line) continue;
          try {
            const said = svc.get(taskId, { projectId })?.comments.some((c) => c.content === line);
            if (!said) svc.addComment({ taskId, author: "system", kind: "service", content: line });
          } catch (err) { console.warn(`[land] nota di attesa non scritta per ${taskId}:`, err); }
        }
      } else if (res.status === "skipped") {
        svc.addComment({ taskId, author: "system", content: `⚠️ Land NON riuscito: ${res.reason}. Il branch del task NON è su main. Risolvi e rilancia "Landa su main".` });
        // Il thread lo diceva onestamente e lo STATO diceva il contrario: la card
        // restava in Done col codice fuori da main, cioè nell'unica colonna che
        // nessuno riapre — e il GC dei worktree può potare quel ramo. Misurato
        // l'11/08 su `2e6964cb`. Ora un land fallito ritira la card, con la
        // causa nella riga di storico; l'unico `skipped` che la lascia chiusa è
        // «non c'era niente da atterrare».
        const cur = svc.get(taskId, { projectId })?.task;
        // The delivery commit decides whether a missing branch is a loss or a
        // no-op (see `landFallout`): an analysis card whose branch was reaped
        // after a "nothing to land" must be closable.
        const fall = landFallout(res.code, {
          deliveryCommit: cur ? (cur.deliveryCommit ?? null) : undefined,
          // Only when the land looked for it: a card with a delivery branch was measured on that one,
          // and `prior_branch` is never cleared, so an old value would give a false reason.
          priorBranch: cur?.deliveryBranch?.trim() ? null : (cur?.priorBranch ?? null),
          reason: res.reason,
        });
        // Da `done` la card si RITIRA; da `review` non si è mai mossa (il land
        // non approva più prima di atterrare) e ci resta — tranne dove il
        // fallout la manda dall'agente, che è l'unico posto in cui c'è qualcosa
        // da fare. `no-branch` (`fall.status === null`) non è un fallimento:
        // non c'era niente da atterrare, e la card si accetta.
        if (!fall.status) {
          nothingToLand.settle(projectId, taskId, "non c'era nessun ramo da atterrare", { recheck: landOpts?.recheck, verifiedEmpty: true, signer: landOpts?.signer });
        } else if (cur && closedOnPurpose(cur)) {
          // Same guard as the `conflict` branch, same reason: `landingState`
          // (written below, unconditionally) is enough to surface the "not
          // on main" band with its own button — reopening a human decision
          // is not needed to make it reachable. The comment just above
          // already said why the land failed; this one only says why the
          // card stays closed anyway.
          svc.addComment({ taskId, author: "system", content: stayedClosedLine(cur) });
        } else if (cur && (cur.status === "done" || cur.status === "review") && cur.status !== fall.status) {
          try {
            // `actor: "human"` è l'asse dei PERMESSI (nessun agente riporta
            // indietro un task chiuso); `by: "system"` è la firma vera, perché
            // a ritirarla è la macchina — stessa scelta del ramo `conflict`.
            svc.update({
              taskId, actor: "human", by: "system", projectId,
              patch: { status: fall.status },
              statusReason: fall.reason,
            });
          } catch (err) { console.warn(`[land] impossibile spostare ${taskId} dopo il land fallito:`, err); }
          if (fall.resume && svc.get(taskId, { projectId })?.task.status === fall.status) {
            sendBackAfterLand(projectId, taskId, res.code === "merge-group-red" ? `${fall.resume}\n\n${res.reason}` : fall.resume);
          }
        }
      }
      // ── The outcome is RECORDED now, not reconstructed later ─────────────
      //
      // `landingState` used to be written only by a pass every 30 minutes that,
      // given the delivery commit, tries to INFER whether its content is on
      // main. Two problems: the verdict arrived up to half an hour late (red on
      // work that had just landed), and the inference is wrong. Tried by hand
      // on 108 cards: the reverse patch gives 20 false alarms, the distinctive
      // line 5, and the "NON su main" message in the thread is there on cards
      // that landed fine too, because it is emitted at DELIVERY. The only proof
      // that holds is valid as long as the branch exists, that is, NOW.
      //
      // So here we write what the land HAS SEEN (`merged` = landed, failed =
      // not landed) and mark it witnessed, so the periodic pass skips it
      // instead of overwriting it with its inference. Only where the land does
      // not know (no branch to look at, or "there was nothing to bring over")
      // do we ask the repo.
      // portare») si chiede al repo.
      const verdict: LandingState | "ask" =
        res.status === "merged" ? (proof === true ? (pushFailure ? "unpushed" : "landed") : "unverifiable")
        : res.status === "conflict" ? "unlanded"
        : res.status === "skipped" && res.code !== "no-branch" && res.code !== "pull-request-waiting-ci" ? "unlanded"
        : "ask";
      const waiting = res.status === "skipped" && res.code === "pull-request-waiting-ci";
      // A waiting land has no verdict yet: stamping "unlanded" would show a debt on a card whose PR is queued.
      if (!waiting) { try { await opts?.stampLanding?.(taskId, verdict); } catch { /* la spia non fa fallire un land */ } }
      const updated = svc.get(taskId, { projectId })?.task;
      if (updated) broadcastToAll({ type: "task:updated", projectId, task: updated });
      // Hands the outcome back to the queue ticket: GET /land reports it right
      // away, without having to re-read the task through a second GET.
      // `verdict === "ask"` covers the cases where the land does not know (no
      // branch, or the branch was already on main): they map to "skipped" for
      // the MCP caller.
      // `unpushed` did land (on the local main): for the queue it is `landed`,
      // the card carries the defect.
      const ticketOutcome: LandOutcomeResult['outcome'] =
        waiting ? "waiting" : verdict === "ask" ? "skipped" : verdict === "unpushed" ? "landed" : verdict;
      // The reason is only useful when the merge was refused: it is what the
      // MCP reports directly instead of leaving the caller to open the card's
      // thread.
      const ticketReason: string | null =
        verdict === "unlanded"
          ? (res.status === "conflict"
            ? (res.realignConflict
              ? `il ramo era indietro di ${res.realignConflict.behind} commit e il realign ha fatto conflitto`
              : res.conflictFiles ? `la PR della card è in conflitto con main${res.conflictFiles.length > 0 ? ` (${res.conflictFiles.slice(0, 20).join(", ")})` : ""}` : `il merge ha fatto conflitto con main${res.mergeConflictFiles ? ` (${res.mergeConflictFiles.slice(0, 20).join(", ")})` : ""}`)
            : res.status === "skipped" ? (res.reason ?? null) : null)
          : res.status === "skipped" && res.code === "no-branch"
            // Never let a caller read an empty reason as "accepted": nothing was landed.
            ? "nessun ramo di consegna: non c'è niente da atterrare e la card NON risulta su main"
            : null;
      return { outcome: ticketOutcome, reason: ticketReason };
    } catch (e) {
      // ── The path that produced "zero comments, zero reason" ────────────────
      //
      // This `catch` covered git, the comments, the worktree pruning and the
      // rebuild, and it covered them with a `console.error`. What whoever looks
      // at the board got was a card in Done with the code on its branch and a
      // thread that says nothing: the very state the "noisy" failed land
      // (`skipped`) learned to avoid, reached through the back door.
      //
      // Now an exception says three things, in the order they are needed: the
      // line in the thread, the `unlanded` verdict on the card, and the
      // withdrawal from Done, because a card closed on work that has not landed
      // is the one the worktree GC may prune. Then it RETHROWS: the queue
      // ticket is the only place where whoever pressed "Landa" can still read
      // how it went.
      const msg = e instanceof Error ? e.message : String(e);
      console.error("[land] failed for", taskId, e);
      try {
        svc.addComment({
          taskId, author: "system",
          content: `⚠️ Land NON riuscito (errore interno): ${msg}. Il branch del task NON è su main. Rilancia "Landa su main" quando la causa è risolta.`,
        });
      } catch (err) { console.warn("[land] impossibile commentare l'errore di", taskId, err); }
      try { await opts?.stampLanding?.(taskId, "unlanded"); } catch { /* la spia non fa fallire il resto */ }
      try {
        const cur = svc.get(taskId, { projectId })?.task;
        // A card closed on purpose stays closed, whatever the land threw.
        if (cur && closedOnPurpose(cur)) {
          svc.addComment({ taskId, author: "system", content: stayedClosedLine(cur) });
        } else if (cur && cur.status === "done") {
          // `actor: "human"` è l'asse dei PERMESSI, `by: "system"` la firma vera:
          // stessa scelta dei rami `conflict` e `skipped`.
          svc.update({
            taskId, actor: "human", by: "system", projectId,
            patch: { status: "in_progress" },
            statusReason: "il land è fallito con un errore interno",
          });
        }
        const t = svc.get(taskId, { projectId })?.task;
        if (t) broadcastToAll({ type: "task:updated", projectId, task: t });
      } catch (err) { console.warn(`[land] impossibile ritirare ${taskId} da done:`, err); }
      throw e instanceof Error ? e : new Error(msg);
    }
  }

  return { runningAttempts, cardTurnIsLive, cutLiveTurn, landings, enqueueLand, enterCiPhase, landDirect, afterDelivery, autoLander, nodeMeter, sweepAutoLand, startScheduledPassOnGreen, enqueueLandOnDone, holdDoneForSilentCi, landProof, explainNothingToLand, landTask } satisfies Partial<TasksLate> & Record<string, unknown>;
}
