/**
 * The review door of a delivery: the gates a PATCH to `review` passes (hook,
 * publish, worktree, preview, checks, entry CI) and the legs that answer 202
 * while they run. Moved out of `createTasksGuards` (server/routes/tasks-guards.ts),
 * behaviour unchanged; the guards build it once and hand out `reviewDeliveryGate`.
 */
import { isAgentAuthor } from "../../shared/comment-author";
import { commentAsksHuman, type Task } from "../services/tasks";
import { ChecksInterruptedError, createChecksGate } from "../services/checks-gate";
import { createEntryCiGate, entryCiRefusal, type EntryCi } from "../services/entry-ci-gate";
import { REVIEW_CI_NOTE_PREFIX } from "../services/review-ci-gate";
import { sqliteReviewWaitStore } from "../services/node-review-gate";
import { checksLanes } from "./tasks-checks-delivery";
import { unansweredAskRefusal } from "../services/tasks/ask-options";
import type { TasksCore, TasksLate } from "./tasks-scope";

/** Ceiling for a delivery step that has no poll leg of its own (user hook, worktree probe). */
export const DELIVERY_STEP_TIMEOUT_MS = 30_000;
/** What the whole gate may take on top of the leg the client asked for, before the request is answered anyway. */
const DELIVERY_ANSWER_MARGIN_MS = 2_000;

/** Resolves `"timeout"` when `work` is still running after `ms`; the work is left to finish alone. */
async function withinDeadline<T>(work: Promise<T>, ms: number): Promise<T | "timeout"> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<"timeout">((resolve) => { timer = setTimeout(() => resolve("timeout"), ms); });
  try { return await Promise.race([work, late]); } finally { clearTimeout(timer); }
}

export function createReviewDeliveryGate(core: TasksCore, late: TasksLate) {
  const { opts, svc, db, json, broadcastToAll } = core;
  const { checksWaitSince } = late;
  const runChecksGate: TasksLate["runChecksGate"] = (...args) => late.runChecksGate(...args);
  const tellChatAboutChecksWait: TasksLate["tellChatAboutChecksWait"] = (...args) => late.tellChatAboutChecksWait(...args);
  const rememberDelivery: TasksLate["rememberDelivery"] = (...args) => late.rememberDelivery(...args);
  const forgetDeliveryMemo: TasksLate["forgetDeliveryMemo"] = (...args) => late.forgetDeliveryMemo(...args);
  const settleDelivery: TasksLate["settleDelivery"] = (...args) => late.settleDelivery(...args);

  /**
   * THE PREVIEW STEP, OUTSIDE THE REQUEST TOO — same shape as the checks gate
   * just below it (`checks-gate.ts`), and for the same reason: booting a
   * preview can mean install/build steps and a readiness wait that run to
   * minutes (measured: one delivery held the request 18 minutes before
   * answering "no preview, memory under the floor"). A single HTTP leg must
   * never hold that: it answers `pending` and the MCP client
   * (`callUpdateTask`) retries, exactly like it already does for the checks
   * run. The REQUIREMENT ITSELF IS UNCHANGED — a `visibile` card still needs a
   * real preview to enter review — only the wait for it got a leg, PLUS one
   * more thing a leg needs that a plain `await` did not: a rejection must
   * `previewGate.forget(taskId)` (just below), or the retained `ok: false`
   * outcome answers every retry within `CHECKS_RESULT_RETAIN_MS` with the same
   * stale 409 instead of booting the preview again.
   */
  // SERIALIZING IT WOULD BE A REGRESSION OF ITS OWN: before this gate existed
  // every PATCH booted its own preview inline, so N cards moving to review at
  // once booted N dev servers at once. `createChecksGate()`'s default
  // (`maxConcurrent: 1`) is tuned for the CPU-bound test suite below, where a
  // sixth parallel run saturates the same 12 cores every other run needs; a
  // preview boot is mostly install/network/readiness wait, not CPU, so there is
  // no equivalent argument for queuing one 18-minute boot in front of every
  // other card's. `checksLanes() * 4` keeps the same cores-aware shape without
  // reintroducing that queue.
  const previewGate = createChecksGate({ maxConcurrent: checksLanes() * 4 });
  // So `settleDelivery` (tasks-checks-delivery.ts) knows a remembered PATCH
  // must wait for THIS gate too, not just the checks one — see its leg below.
  late.registerDeliveryGate((id) => previewGate.isRunning(id));

  const noteEntryCi = (taskId: string, content: string): void => {
    svc.addComment({ taskId, author: "system", kind: "comment", content, replaces: REVIEW_CI_NOTE_PREFIX, once: true });
    const task = svc.get(taskId)?.task;
    if (task) broadcastToAll({ type: "task:updated", projectId: task.projectId, task });
  };
  const waitForEntryCi = createEntryCiGate({ store: sqliteReviewWaitStore(db), run: opts?.reviewCiRun, pollMs: opts?.entryCiPollMs, note: noteEntryCi });
  /** One wait per card, joined by every leg of its delivery; it holds no CPU, so it needs no lane. */
  const entryCiGate = createChecksGate({ maxConcurrent: 1000 });
  late.registerDeliveryGate((id) => entryCiGate.isRunning(id));

  /**
   * THE DOOR OF REVIEW ON A BOARD WITH NO COMMANDS (`entry-ci-gate.ts`): a red
   * pull request goes back to its author, a CI still running keeps the card out
   * of review. Same legs as the checks round: 202 while it waits, and the server
   * re-issues the PATCH when GitHub has settled.
   */
  async function entryCiLeg(
    taskId: string,
    projectId: string,
    body: Record<string, unknown> | null,
    legMs: number,
    pathname: string,
  ): Promise<Response | null> {
    if (svc.getBoardSettings(projectId).reviewChecks.length) return null;
    // Under the ceiling of every other delivery step: a lookup that never answers must not hold the reply.
    const found = await withinDeadline((async () => {
      const ref = await opts?.taskDeliveryRef?.(taskId).catch(() => null);
      const repo = ref?.commit ? await opts?.integrationRepo?.(taskId).catch(() => null) : null;
      return ref?.commit && repo ? { repo, branch: ref.branch, commit: ref.commit } : null;
    })(), opts?.stepTimeoutMs ?? DELIVERY_STEP_TIMEOUT_MS);
    if (found === "timeout") noteEntryCi(taskId, `${REVIEW_CI_NOTE_PREFIX} non letta (la lettura della consegna non ha risposto). Entra in review senza.`); // allow-italian: user-facing board comment
    if (!found || found === "timeout") return null;
    const delivery = found;
    const enteredAs = svc.get(taskId, { projectId })?.task.status;
    const leg = await entryCiGate.leg(taskId, {
      commit: delivery.commit,
      legMs,
      run: async () => {
        const ci = await waitForEntryCi(taskId, delivery, () => svc.get(taskId, { projectId })?.task.status === enteredAs);
        if (!ci) throw new ChecksInterruptedError("cancelled");
        settleDelivery(taskId);
        return { ok: !entryCiRefusal(ci, delivery.commit), comment: JSON.stringify(ci) };
      },
    });
    if (!leg) return null;
    if ("pending" in leg || "interrupted" in leg) {
      if (body) rememberDelivery(taskId, pathname, body);
      return json({ pending: true, code: "review_ci_running", legMs, status: enteredAs ?? null }, 202);
    }
    // Read once: the same commit delivered again asks GitHub again.
    entryCiGate.forget(taskId);
    const refusal = entryCiRefusal(JSON.parse(leg.comment) as EntryCi, delivery.commit);
    if (!refusal) return null;
    forgetDeliveryMemo(taskId);
    return json({ error: refusal, code: "review_ci_red" }, 409);
  }

  /**
   * The two structural gates a DELIVERY passes before the store sees the
   * PATCH, shared by the session route and the global coordinator route so
   * they cannot drift: (1) the worktree must be clean, or unreachable-but-
   * branchless; (2) the board's review checks must be green, with the 202
   * "still running" leg remembered in `pendingDeliveries` so the server can
   * re-issue THIS request on `pathname` when the run ends.
   *
   * The probe's `null` answer ("no branch worktree found") is refused when the
   * task has, or had, a branch: a worktree deleted before review or a topic
   * link broken by the release both mean "do not know", and in a gate that
   * means "no". A task that never had a branch (in-place work) passes.
   *
   * Questions are exempt: an agent asking mid-work legitimately has a dirty
   * worktree. "Is it a question" is `commentAsksHuman`, NOT the presence of
   * the ```question fence, which the server wraps around every options list
   * (measured 13/08: 331 of 437 fenced comments were deliveries).
   *
   * Returns the refusal (or the 202) to send, `null` when the PATCH may go on.
   */
  async function reviewDeliveryGateNow(
    taskId: string,
    projectId: string,
    body: Record<string, unknown> | null,
    legMs: number,
    pathname: string,
    chat: { sessionKey: string; topicId: string | null },
  ): Promise<Response | null> {
    if (body?.status !== "review") return null;
    let isDelivery = false;
    let reviewGateTask: ReturnType<typeof svc.get> | null = null;
    try {
      reviewGateTask = svc.get(taskId, { projectId });
      const lastOwn = reviewGateTask ? [...reviewGateTask.comments].reverse().find(
        (comment) => isAgentAuthor(comment.author) && comment.kind === "comment",
      ) : null;
      const isQuestion = commentAsksHuman(lastOwn?.content);
      isDelivery = !!reviewGateTask && reviewGateTask.task.status !== "review" && !isQuestion;
    } catch { /* best-effort: a store hiccup must never block a delivery */ }
    if (!isDelivery) return null;

    // THE USER'S OWN GATE COMES FIRST (HOOKS-02): a `task-deliver` hook that
    // exits non-zero refuses the move with a code of its own and its stderr
    // as the reason, the twin of the refusals below. It is the cheapest gate
    // of the chain, so it runs BEFORE the dirt probe and the checks: a rule
    // that says no must not cost a git status and a full check run first.
    // The command runs in the worktree of the card when there is one, else
    // in the repo root.
    if (opts?.hooks) {
      // A checkout lookup that hangs is treated like one that failed: no ref, the gate carries on.
      const refOrLate = opts.taskCheckoutRef
        ? await withinDeadline(opts.taskCheckoutRef(taskId).catch(() => null), opts.stepTimeoutMs ?? DELIVERY_STEP_TIMEOUT_MS)
        : null;
      const ref = refOrLate === "timeout" ? null : refOrLate;
      const cwd = ref?.cwd
        ?? opts.repoRootFor?.({ taskId, projectId, assignedTopicId: reviewGateTask?.task.assignedTopicId ?? null })
        ?? "";
      const verdictOrLate = await withinDeadline(opts.hooks.run("task-deliver", {
        hook_event_name: "task-deliver",
        session_id: chat.sessionKey,
        cwd,
        task_id: taskId,
        project_id: projectId,
        commit: ref?.commit ?? null,
      }), opts.stepTimeoutMs ?? DELIVERY_STEP_TIMEOUT_MS);
      // Fail open: a hook that outlives the ceiling must not leave the card stuck, a retry would hit the same wait.
      if (verdictOrLate === "timeout") console.warn(`[review-gate] task-deliver hook exceeded the ceiling for ${taskId}: delivery goes on`);
      const verdict = verdictOrLate === "timeout" ? { ok: true as const } : verdictOrLate;
      if (!verdict.ok) return json({ error: verdict.reason, code: "review_hook_refused" }, 409);
    }

    if (opts?.taskStrayBranches) {
      try {
        const strayOrLate = await withinDeadline(opts.taskStrayBranches(taskId), opts.stepTimeoutMs ?? DELIVERY_STEP_TIMEOUT_MS);
        if (strayOrLate !== "timeout" && strayOrLate) {
          return json({ error: strayOrLate, code: "review_commits_off_branch" }, 409);
        }
      } catch { /* best-effort: a git hiccup must never block a delivery */ }
    }

    // spec-flow D24 BEFORE the push: the same `check-work-ref` CI runs, so a branch
    // that declares no requirement is fixed in this turn, not after a CI round.
    // Fail open like the stray-branch gate: CI still holds the line.
    if (opts?.taskWorkRef) {
      try {
        const refusalOrLate = await withinDeadline(opts.taskWorkRef(taskId), opts.stepTimeoutMs ?? DELIVERY_STEP_TIMEOUT_MS);
        if (refusalOrLate === "timeout") console.warn(`[review-gate] work-ref check exceeded the ceiling for ${taskId}: delivery goes on`);
        else if (refusalOrLate) return json({ error: refusalOrLate, code: "review_needs_work_ref" }, 409);
      } catch (err) {
        // Best-effort: a check that cannot run must never block a delivery, but it must leave a trace.
        console.warn(`[review-gate] work-ref check failed for ${taskId}: delivery goes on`, err);
      }
    }

    // Work cited on a branch that is on no origin and in no pull request: no
    // reviewer can read it, so it goes back before a review is spent on it.
    const unpublishedOrLate = await withinDeadline(
      svc.unpublishedDelivery(taskId, projectId, typeof body.summary === "string" ? body.summary : null),
      opts?.stepTimeoutMs ?? DELIVERY_STEP_TIMEOUT_MS,
    );
    if (unpublishedOrLate === "timeout") console.warn(`[review-gate] unpublished-branch check exceeded the ceiling for ${taskId}: delivery goes on`);
    else if (unpublishedOrLate) return json({ error: unpublishedOrLate, code: "review_needs_published_branch" }, 409);

    if (opts?.taskPublishBranch) {
      // Fail closed: a push that times out or throws is a card that is NOT in review, with the reason on it.
      const publishStep = opts.stepTimeoutMs ?? DELIVERY_STEP_TIMEOUT_MS;
      const unpublished = await withinDeadline(
        opts.taskPublishBranch(taskId).catch((err: unknown) => `publishing the branch failed: ${err instanceof Error ? err.message : String(err)}`),
        publishStep,
      );
      const refusal = unpublished === "timeout" ? `publishing the branch took more than ${publishStep / 1000} s: try again, THEN set status='review'` : unpublished;
      if (refusal) return json({ error: refusal, code: "review_branch_unpublished" }, 409);
    }

    if (opts?.taskWorktreeDirtProbe) {
      try {
        const probeOrLate = await withinDeadline(opts.taskWorktreeDirtProbe(taskId), opts.stepTimeoutMs ?? DELIVERY_STEP_TIMEOUT_MS);
        // Fail open as for the hook: a stuck probe is logged and skipped, never a permanent refusal.
        if (probeOrLate === "timeout") console.warn(`[review-gate] worktree probe exceeded the ceiling for ${taskId}: delivery goes on`);
        const probe = probeOrLate === "timeout" ? { ok: true, paths: [] as string[] } : probeOrLate;
        if (probe === null) {
          const hasBranch =
            !!reviewGateTask?.task.deliveryBranch ||
            opts.taskHasBranchAttempt?.(taskId) === true;
          // Worktree released AFTER the land: the work is on main and no worktree of the
          // branch holds uncommitted changes (confirmed, not assumed), so accept.
          const onMain = hasBranch && opts.taskReleasedDeliverySafe
            ? await withinDeadline(opts.taskReleasedDeliverySafe(taskId, projectId).catch(() => false), opts.stepTimeoutMs ?? DELIVERY_STEP_TIMEOUT_MS)
            : false;
          if (hasBranch && onMain !== true) {
            return json({
              error:
                "cannot verify the worktree state: the branch worktree is no longer " +
                "reachable (the slot was released before review). " +
                "commit your work and ensure the worktree is still linked, " +
                "THEN set status='review'",
              code: "review_needs_commit",
            }, 409);
          }
        } else if (!probe.ok || probe.paths.length > 0) {
          const dirt = probe.paths;
          if (!probe.ok) {
            return json({
              error:
                "cannot read the worktree status (git status failed). " +
                "make sure your worktree has no uncommitted changes, " +
                "THEN set status='review'",
              code: "review_needs_commit",
            }, 409);
          }
          return json({
            error:
              `your worktree has ${dirt.length} uncommitted change${dirt.length === 1 ? "" : "s"} ` +
              `(${dirt.slice(0, 3).join(", ")}${dirt.length > 3 ? ", …" : ""}). ` +
              "commit them on your branch (or discard leftovers), THEN set status='review'",
            code: "review_needs_commit",
          }, 409);
        }
      } catch { /* best-effort: a git/store hiccup must never block a delivery */ }
    }

    // THE PREVIEW GATE, and it runs BEFORE the commands because it costs a
    // field read while they cost minutes: a delivery that cannot pass should
    // learn it now, not after the suite.
    //
    // It only ever looks at cards the board has ALREADY labelled `visibile`
    // (`deriveCloser`: they touch `client/src/**` outside the tests), which is
    // the narrow reading on purpose. A card whose label has not been derived
    // yet — the derivation happens further down the same delivery — is NOT
    // held back: the gate answers about what is written, never about what it
    // guesses will be written. `decisione` and `invisibile` pass untouched,
    // and so does a human moving a card by hand.
    //
    // Why only that class: asking every card for a preview manufactures
    // artefacts on deliveries with nothing to show, which is how a gate starts
    // producing evidence for itself instead of for the person reading it.
    const reviewLabels = reviewGateTask?.task.labels ?? [];
    if (reviewLabels.some((l) => l.label === "visibile")) {
      let preview = (reviewGateTask?.task.previewImage ?? "").trim();
      // AN AGENT ON THIS MACHINE CANNOT OPEN A BROWSER (kickoff rule), so it
      // can never produce the before/after shot itself. Before refusing, try
      // «Ricattura evidenza» (the same auto-capture the review edge and the
      // manual action use) ONCE: it boots the card's own worktree and shoots
      // it independently of any agent-side browser. Only if THAT still comes
      // back empty is the refusal the honest answer.
      //
      // IN A LEG, like the checks run right below: `previewGate.leg` starts
      // (or joins) the one `preparePreview` run for this card and waits at
      // most `legMs`. Still going ⇒ `pending`, and the caller returns 202
      // instead of holding the socket for whatever a dev-server boot costs.
      if (!preview && opts?.preparePreview) {
        const previewLeg = await previewGate.leg(taskId, {
          commit: null,
          legMs,
          run: async () => {
            try { await opts.preparePreview!(taskId); } catch { /* best-effort */ }
            const shot = (svc.get(taskId, { projectId })?.task.previewImage ?? "").trim();
            // THE CLIENT MAY ALREADY BE GONE: a remembered PATCH (`rememberDelivery`
            // above) only gets re-issued by something calling `settleDelivery` once
            // this leg ends. The checks round below does that for ITSELF; this leg
            // must too, or a client that stops polling after the first 202 leaves
            // the card `in_progress` forever once the preview is ready.
            settleDelivery(taskId);
            return { ok: !!shot, comment: shot };
          },
        }).catch(() => null);
        if (previewLeg && "pending" in previewLeg) {
          if (body && typeof body === "object") rememberDelivery(taskId, pathname, body as Record<string, unknown>);
          return json({
            pending: true,
            code: "review_preview_running",
            legMs,
            status: reviewGateTask?.task.status ?? null,
          }, 202);
        }
        if (previewLeg && "ok" in previewLeg) preview = previewLeg.comment;
      }
      if (!preview) {
        // A REJECTED DELIVERY MUST NOT COME BACK BY ITSELF. Without this the
        // remembered row (`rememberDelivery` above, if the preview leg itself
        // went pending first) would survive the 409: a boot after the rejection
        // would reissue the PATCH and reboot the preview of a card the agent
        // never redelivered, exactly like `forgetDeliveryMemo` below does for
        // the checks gate's own 409 (`review_needs_green_checks`). The preview
        // gate itself must forget too: `leg()` is called with `commit: null`
        // above (the preview is not tied to one commit), so a retained `ok:
        // false` outcome (`CHECKS_RESULT_RETAIN_MS`, 5 min) would otherwise
        // read as "the same delivery, asked again" and answer every retry
        // with the SAME stale 409 instead of booting the preview again.
        previewGate.forget(taskId);
        forgetDeliveryMemo(taskId);
        return json({
          error:
            "this card is labelled `visibile` (it touches client/src), so the reviewer " +
            "opens it to LOOK at something. attach the durable evidence with " +
            "update_task(previewImage=<absolute path>): a screenshot of one state, a " +
            "clip of a behaviour, or a diagram. THEN set status='review'",
          code: "review_needs_preview",
        }, 409);
      }
    }

    // Second gate, AFTER the commit one: the commands run on committed code,
    // so it only makes sense once there is some. A red goes back to the agent
    // with the command output, the real reason, so the repair starts there.
    //
    // In LEGS, not in one breath: the run lives in the registry and this
    // request waits at most `legMs`. The 202 is not a verdict, it is "call
    // again": the task does not move until there is one, and the MCP client
    // (callUpdateTask) is the one that polls.
    const outcome = await runChecksGate(taskId, projectId, legMs).catch(() => null);
    const legInFlight = (task: Task | undefined) => json({
      pending: true,
      code: "review_checks_running",
      legMs,
      status: task?.status ?? null,
      checksState: task?.checksState ?? "running",
    }, 202);
    // THE SERVER STOPPED THE ROUND: nothing was measured, so this is neither a
    // red nor "no checks". Read as `null` it let the PATCH go on and the card
    // entered review with `checksState: running` on every watcher reload. The
    // answer is the one of a leg still in flight, not an error: the only
    // client (`callUpdateTask`) calls again, meets the closed socket and
    // retries it within its transport grace, and after the restart a fresh
    // round measures the delivery. A 503 was thrown at the agent instead, which
    // cannot wait a minute and called again into the dead server.
    if (outcome && "interrupted" in outcome) {
      // NOTHING WAS MEASURED, AND THE DELIVERY IS NOT LOST EITHER. The swap
      // brake's round restarts in THIS process (`settleDelivery`); the
      // shutdown's restarts in the NEXT one, from the row
      // (`resumePendingDeliveries`).
      //
      // A shutdown used to forget it here, and that was safe only while a card
      // turn held every planned reload back: the agent's leg came back after
      // the restart and asked again. Since 2026-09-16 a reload no longer waits
      // for a delivery whose checks are only waiting, so the leg may never come
      // back - the turn died with the process - and forgetting the delivery
      // would leave the card `in_progress` with nobody left to ask.
      if (body && typeof body === "object") rememberDelivery(taskId, pathname, body as Record<string, unknown>);
      return legInFlight(svc.get(taskId, { projectId })?.task);
    }
    if (outcome && "pending" in outcome) {
      // Remembered with the body as sent: the server re-issues THIS request
      // on the same path when the run ends, should the client stop polling -
      // or should the process itself go away first.
      if (body && typeof body === "object") rememberDelivery(taskId, pathname, body as Record<string, unknown>);
      const task = svc.get(taskId, { projectId })?.task;
      tellChatAboutChecksWait(chat.sessionKey, chat.topicId, taskId, projectId, task);
      return legInFlight(task);
    }
    forgetDeliveryMemo(taskId);
    checksWaitSince.delete(taskId);
    if (outcome && !outcome.ok) {
      return json({ error: outcome.comment, code: "review_needs_green_checks" }, 409);
    }
    return outcome ? null : entryCiLeg(taskId, projectId, body, legMs, pathname);
  }

  /** The gates of a delivery still running after their request was answered, one per card. */
  const deliveryJobs = new Map<string, Promise<Response | null>>();
  late.registerDeliveryGate((id) => deliveryJobs.has(id));
  /** Timed-out requests of one job share one follower; it re-issues the latest of them. */
  const followedJobs = new WeakMap<Promise<Response | null>, { pathname: string; body: Record<string, unknown> }>();

  /**
   * THE DELIVERY NEVER HOLDS THE AGENT. The inner legs already answer 202 for
   * the preview and the checks, but everything before them (hook, publish,
   * realign on main) ran inside the request. Past `legMs` plus a margin the
   * request is answered 202 and the gates go on alone: a pass re-issues the
   * same PATCH, a refusal is written on the card and wakes the agent.
   * A PATCH the server re-issued itself has nobody waiting and is never cut.
   */
  async function reviewDeliveryGate(...args: Parameters<typeof reviewDeliveryGateNow>): Promise<Response | null> {
    const [taskId, projectId, body, legMs, pathname] = args;
    // Said before any check runs: a delivery accepted «in the background» and refused after it wakes nobody in time.
    const unanswered = body?.status === "review"
      ? unansweredAskRefusal(body.human_ask ?? body.humanAsk, body.human_ask_class ?? body.humanAskClass, body.human_ask_options ?? body.humanAskOptions, body.human_ask_open ?? body.humanAskOpen)
      : null;
    if (unanswered) return json({ error: `human_ask_options: ${unanswered}`, code: "ask_without_answers" }, 400);
    if (body?.status !== "review" || late.isReissue()) return reviewDeliveryGateNow(...args);
    // Every pending answer says whether a refusal will wake the agent.
    const pending = (payload: object) => json({ ...payload, wakes: late.wakesOnRefusal(taskId) }, 202);
    let job = deliveryJobs.get(taskId);
    if (!job) {
      job = reviewDeliveryGateNow(...args).finally(() => deliveryJobs.delete(taskId));
      deliveryJobs.set(taskId, job);
    }
    const answered = await withinDeadline(job, legMs + DELIVERY_ANSWER_MARGIN_MS);
    if (answered !== "timeout") {
      return answered?.status === 202 ? pending((await answered.clone().json()) as object) : answered?.clone() ?? null;
    }
    rememberDelivery(taskId, pathname, body);
    const followed = followedJobs.has(job);
    followedJobs.set(job, { pathname, body });
    if (!followed) {
      const running = job;
      void running.then((refusal) => {
        if (!refusal) {
          // The inner gates drop the memo on a pass: written again, then re-issued.
          const last = followedJobs.get(running)!;
          rememberDelivery(taskId, last.pathname, last.body);
          settleDelivery(taskId);
        } else if (refusal.status !== 202) {
          return late.refuseDelivery(taskId, refusal.clone());
        }
      }).catch((err) => console.warn(`[review-gate] background delivery of ${taskId} failed`, err));
    }
    const task = svc.get(taskId, { projectId })?.task;
    return pending({ pending: true, code: "review_checks_running", legMs, status: task?.status ?? null, checksState: task?.checksState ?? null });
  }

  return { reviewDeliveryGate };
}
