/**
 * A person's word on a board card: the review decision, the answers to its questions and the comment thread.
 * Moved out of `createBoardRoutes` (server/routes/tasks-board.ts), behaviour
 * unchanged; the two routes stay two handlers so the router keeps asking them
 * at the places they were matched.
 */
import { commentAskRefusal, storeCommentAsk, writeAskFields } from "../services/tasks/ask-fields";
import { refuseArchived } from "./tasks-archived";
import { isLandedWork, pressedADeadQuickReply } from "../../shared/board";
import { landedOnMain } from "./tasks-ci-phase";
import { isHeld } from "../services/step-owners";
import { answerRoutedAsk, pendingRoutedAsk, routedAskIsConfirmation, DEAD_QUESTION_LINE } from "../services/board-ask-routing";
import { PERSON } from "../services/turn-gate";
import { answerPendingMailFromThread } from "../lib/outbound-mail-ledger";
import { isConfirmReply } from "../lib/outbound-gate";
import { isLandActionLabel, isPublishActionLabel, type Task } from "../services/tasks";
import { interceptBoardAction } from "../services/board-actions";
import { gateThenLoadBeforeLand, passQueueGate } from "../services/land-gate";
import { createApprovalCiGate } from "../services/approval-merge-group-gate";
import { isNodeCard } from "../lib/node-card";
import { archiveGate } from "../services/owner-request";
import { isSightOkYes, sightOkHoldOf, sightDelegationFor } from "../services/visual-ok-gate";
import { FRESH_SESSION_NOTE } from "../../shared/task-comment-service";
import { approveDeliveryGuard, DELIVERY_MISSING_CODE, unrecordedWorkReason, createGitDeliveryProbe, createGitPriorWorkProbe } from "../services/approve-delivery-guard";
import { hasCodeToLand } from "../../shared/board";
import { PERSON_SIGNER } from "../lib/request-signer";
import { answerCardQuestions, cardAnswerDeps } from "../services/card-answers";
import { isPersonByInterface, personOnlyBody } from "../lib/person-signature";
import { createPersonOkLand } from "../services/person-ok-land";
import { recordPathEvent } from "../services/landing-path";
import type { BoardRouteDeps } from "./tasks-board";

/** What the two routes read: the router's own deps, plus the closures `createBoardRoutes` builds. */
export type BoardFeedbackRouteDeps = Pick<BoardRouteDeps,
  | "ctx" | "dispatcher" | "opts" | "matchRoute" | "json" | "readJSON" | "broadcastToAll" | "svc" | "fail"
  | "askRouting" | "landings" | "filterMedia" | "checksRedGate" | "enqueueLand" | "enterCiPhase" | "landDirect"
  | "publishProject" | "proposeDeployIfConfigured" | "sweepRemoteDelivery" | "capturaConsegna"
> & {
  approvalCi: ReturnType<typeof createApprovalCiGate>;
  landAfterPersonOk: ReturnType<typeof createPersonOkLand>["landAfterPersonOk"];
  personsApproval: (req: Request, taskId: string) => Response | null;
  requestCardProcessStop: (cardId: string) => void;
  deliveryProbe: ReturnType<typeof createGitDeliveryProbe>;
  priorWorkProbe: ReturnType<typeof createGitPriorWorkProbe>;
};

/** Who signs the request, and where it came from: both read once by the router. */
export interface FeedbackRequest {
  signer: string;
  actionOrigin: "interface" | "api";
}

export function createBoardFeedbackRoutes(deps: BoardFeedbackRouteDeps) {
  const {
    ctx, dispatcher, opts, matchRoute, json, readJSON, broadcastToAll, svc, fail,
    askRouting, landings, filterMedia, checksRedGate, enqueueLand, enterCiPhase, landDirect,
    publishProject, proposeDeployIfConfigured, sweepRemoteDelivery, capturaConsegna,
    approvalCi, landAfterPersonOk, personsApproval, requestCardProcessStop, deliveryProbe, priorWorkProbe,
  } = deps;

  /**
   * The REQUEUE half of an unbound reject: no live session to resume, so
   * back to `todo` with the same FRESH_SESSION_NOTE the explicit
   * `board_review reject` writes. Shared by the review route (reject with no
   * `assignedTopicId`) and by the comment route's reject+requeue on a card
   * in review with nobody to resume: one function, so the two never drift
   * into reading differently in the thread.
   */
  const requeueUnboundReject = (taskId: string, projectId: string, { signer, actionOrigin }: FeedbackRequest): { task: Task; queued: boolean } => {
    const backInQueue = svc.update({
      taskId, actor: "human", by: signer, projectId,
      patch: { status: "todo" }, origin: actionOrigin,
    });
    try {
      svc.addComment({ taskId, author: "system", kind: "service", content: FRESH_SESSION_NOTE });
    } catch { /* the requeue is what matters */ }
    broadcastToAll({ type: "task:updated", projectId, task: backInQueue });
    const queued = backInQueue.status === "todo";
    if (queued && dispatcher) dispatcher.onEnterTodo(projectId, taskId);
    return { task: backInQueue, queued };
  };

  /** POST /api/boards/:projectId/tasks/:taskId/review. `undefined` = not this route. */
  async function review(req: Request, pathname: string, method: string, who: FeedbackRequest): Promise<Response | null | undefined> {
    const { signer, actionOrigin } = who;
    const bReview = matchRoute(pathname, "/api/boards/:projectId/tasks/:taskId/review");
    if (bReview && method === "POST") {
      const body = (await readJSON(req)) as any;
      const decision = body?.decision === "approve" ? "approve" : body?.decision === "reject" ? "reject" : null;
      if (!decision) return json({ error: "decision must be 'approve' or 'reject'", code: "invalid_input" }, 400);
      const archived = refuseArchived(svc.get(bReview.taskId, { projectId: bReview.projectId }), json);
      if (archived) return archived;
      // A card a person took is not sent back by an agent either: nothing automatic touches it.
      // The land and publish labels merge under any decision, a "reject" included.
      const saysLand = isLandActionLabel(body?.comment) || isPublishActionLabel(body?.comment);
      if (decision === "approve" || saysLand || isHeld(ctx.db, bReview.taskId)) {
        const refused = personsApproval(req, bReview.taskId);
        if (refused) return refused;
      }
      // Carried by every accepted answer: what the card's own CI did not measure.
      let approvalWarning: string | null = null;
      let force: unknown = body?.force;
      // An approval passes the queue's gate below; a land asked as a "reject" passes it on its own branch.
      const queueGate = decision === "approve" ? undefined : approvalCi;
      const reply = (answer: object, status?: number) => json(approvalWarning ? { ...answer, approvalWarning } : answer, status);
      // A task with red checks is not accepted by inattention: see
      // `checksRedGate`, which is the land's gate too.
      if (decision === "approve") {
        const gate = await checksRedGate(bReview.projectId, bReview.taskId, body?.force);
        if (gate) return gate;
        // "Done for me" means it goes to main. On a board with the CI phase an approval of a card whose
        // branch is not on main yet is a land: it enters the phase and closes when main confirms it.
        let cur = svc.get(bReview.taskId, { projectId: bReview.projectId })?.task;
        // A UI card (or one whose brief asks for a sight-ok) is not approved through the API until a person
        // wrote their ok in the thread: no header counts, any API client can send it.
        {
          const hold = await sightOkHoldOf(svc.get(bReview.taskId, { projectId: bReview.projectId }), bReview.taskId, opts?.deliveryFiles, sightDelegationFor(svc, bReview.projectId, bReview.taskId));
          if (hold) return json({ error: hold, code: "visual_ok_missing" }, 409);
        }
        // A card in review with no delivery but a `prior_branch` (sent back to the queue, then returned to
        // review by hand) still holds that work: without the branch the approve skipped the CI phase and
        // closed `done` with the code off main (card af67140e). Put the branch back; the capture below
        // reads its commit, and an unreadable branch answers 409.
        // Before that restore: a card with nothing recorded may hold a LATER round's branch, and putting the
        // one sent back in its place would approve the old code.
        if (cur && cur.status === "review" && body?.superseded !== true && !landedOnMain(ctx.db, cur)) {
          const unrecorded = await unrecordedWorkReason(cur, priorWorkProbe);
          if (unrecorded) return json({ error: unrecorded, code: DELIVERY_MISSING_CODE }, 409);
        }
        if (cur && cur.status === "review" && !cur.deliveryBranch && cur.priorBranch?.trim() && body?.superseded !== true) {
          svc.setDeliveryBranch(bReview.taskId, cur.priorBranch.trim());
          cur = svc.get(bReview.taskId, { projectId: bReview.projectId })?.task ?? cur;
        }
        // A card that names a delivery branch closes or lands only over a delivery that exists (card
        // 09047c0e, 18/12: branch absent on origin, no commit, approved and closed `done` with the work
        // orphaned elsewhere). `superseded` and a land already witnessed on main are the exceptions; `force`
        // is not one (it overrides red checks, never a missing delivery). A null commit alone is not a missing
        // delivery (a reply-only or measure-only card closes as before): it is refused only over earlier code
        // of the card that main lacks (an earlier branch, `prior_commit`, a PR of its branches, even closed).
        if (cur && cur.status === "review" && cur.deliveryBranch && body?.superseded !== true && !landedOnMain(ctx.db, cur)) {
          const reread = () => svc.get(bReview.taskId, { projectId: bReview.projectId })?.task ?? cur!;
          const guard = await approveDeliveryGuard(cur, async () => (await capturaConsegna(bReview.taskId)) ? reread() : null, deliveryProbe, priorWorkProbe);
          cur = guard.task;
          if (guard.refusal) return json(guard.refusal, 409);
        }
        if (body?.superseded !== true) {
          const queue = await passQueueGate({ checksRedGate, queueGate: approvalCi }, bReview.projectId, bReview.taskId, force);
          if ("response" in queue) return queue.response;
          ({ force, warning: approvalWarning } = queue);
        }
        // `force` is the person overriding a red: an explicit gesture, it does not go through the phase's bounce.
        // An approval WITH a comment is still an approval: it went done and landed straight, past the
        // phase (2882b9fb, 14/11, main red on the bundle). Only "Landa e pubblica" goes online directly.
        const said = typeof body?.comment === "string" ? body.comment.trim() : "";
        // The clock of a real approval: a queue removal older than it is re-armed (`lastApprovalAt`).
        recordPathEvent(ctx.db, bReview.taskId, "approved");
        // Why it was approved, when the verdict says so (`review_task`): a comment of the signer, after the gates.
        const note = typeof body?.note === "string" ? body.note.trim() : "";
        if (note) {
          try { svc.addComment({ taskId: bReview.taskId, author: signer, content: note, projectId: bReview.projectId, origin: actionOrigin }); }
          catch { /* the verdict counts more than its note */ }
        }
        // "Already on main" is a merge a land saw, not a deduced `landed` (c2908b93): that one enters the phase.
        // Merge switch off and code to land: the card waits in review with the land spelled out. Shared by
        // the normal approve and by `force` (the red-checks override clears the checks gate only, never this).
        const holdForLand = (c: NonNullable<typeof cur>): Response | null => {
        const codeToLand = hasCodeToLand(c);
        if (codeToLand && !isLandActionLabel(said)) {
          let autoMergeOn = true;
          try { autoMergeOn = svc.getBoardSettings(bReview.projectId).dispatchAutoMerge; }
          catch (err) { console.warn("[review] board settings unreadable for", bReview.projectId, err); autoMergeOn = false; }
          if (!autoMergeOn) {
            try {
              svc.addComment({
                taskId: bReview.taskId, author: "system", kind: "comment",
                replaces: "Pronta per il land:",
                content:
                  "Pronta per il land: il merge automatico è spento per questa board " +
                  "(impostazioni della board, «Fondi su main quando la card arriva in Done»). " +
                  `Il lavoro resta sul branch \`${c.deliveryBranch}\`. ` +
                  "Premi «Landa su main» sulla card per fonderlo: la card chiude da sola quando main lo confermerà.",
              });
            } catch { /* the card stays in review below either way */ }
            const noted = svc.get(bReview.taskId, { projectId: bReview.projectId })?.task ?? c;
            broadcastToAll({ type: "task:updated", projectId: bReview.projectId, task: noted });
            return reply(noted, 202);
          }
        }
          return null;
        };
        if (cur && cur.status === "review" && cur.deliveryBranch && force === true
          && body?.superseded !== true && !isPublishActionLabel(said)) {
          const held = holdForLand(cur);
          if (held) return held;
        }
        if (cur && cur.status === "review" && cur.deliveryBranch && !landedOnMain(ctx.db, cur)
          && !isPublishActionLabel(said) && force !== true
          // `superseded` says "this branch will never land": the CI phase would land it (card 619e3a6d,
          // 15/11, a branch holding a part a verifier had rejected went to the merge queue).
          && body?.superseded !== true) {
          // The words go in BEFORE the phase starts: written after, they would read as the person speaking up
          // during the phase, which stops it. Written twice they are one row (author + content dedupe).
          if (said && !isLandActionLabel(said)) {
            try { svc.addComment({ taskId: bReview.taskId, author: signer, content: said, projectId: bReview.projectId, origin: actionOrigin }); }
            catch { /* the phase is what matters */ }
          }
          // The guard above captured the commit and refused a missing delivery: what reaches here has a
          // commit, or a null commit with no earlier code of the card off main (a reply-only card), which
          // `enterCiPhase` declines on its own `!deliveryCommit` guard and `holdForLand` lets close.
          const curForCi = cur;
          if (enterCiPhase(bReview.projectId, bReview.taskId)) {
            return reply(svc.get(bReview.taskId, { projectId: bReview.projectId })?.task ?? curForCi, 202);
          }
          // `enterCiPhase` declined because this board's merge switch is off (`boardCiMode` reads
          // `dispatchAutoMerge` before anything else): the card still carries a commit nobody merged.
          // Falling through to the plain approve below would close it `done` with the work parked on
          // the branch and only a comment saying so — the drag-to-done path is guarded by
          // `enqueueLandOnDone` for exactly this switch, this one was not. The card stays in review,
          // with the land spelled out, same words as that guard's note.
          // Nothing to land (already on main, superseded, an empty or unfinished branch, a card with no
          // session) closes as before: `hasCodeToLand` is the SAME reading the client makes for the land
          // button, so a card never waits in review for a button nobody draws. The words of the land
          // button are the person asking for the land itself, which `interceptBoardAction` below queues.
          const held = holdForLand(curForCi);
          if (held) return held;
        }
      }
      try {
        const comment = typeof body?.comment === "string" ? body.comment : undefined;
        // "Landa e pubblica" = go online: accept + merge to main + push (deploy CI).
        // The agent may offer it at delivery; picking it runs the whole chain.
        // Publishing is a human PICK (this click), executed server-side — the agent
        // never pushes. Check BEFORE the land label (this is the superset action).
        if (isPublishActionLabel(comment)) {
          const { projectId, taskId } = bReview;
          // Publishing is landing plus the push: same gate, all the more so
          // (this is where the work leaves the machine). NO approval here: publishing IS landing plus
          // pushing, and the land closes the card once main confirms it (`settleLanded`).
          const gated = await gateThenLoadBeforeLand({ checksRedGate, queueGate, svc, json }, projectId, taskId, body?.force);
          if ("response" in gated) return gated.response;
          approvalWarning ??= gated.warning;
          // Land + push in the SAME queue turn: publishing pushes the current
          // branch of the checkout, so it must never start while another land
          // is merging on top of it.
          // Publishing is the explicit "online now": it skips the CI phase (the push runs the CI on main).
          // Also the explicit gesture for a CI with NO verdict (docs/board-protocol.md): it carries `force`.
          const ticket = landDirect(projectId, taskId, { force: true });
          void landings.whenSettled(taskId)?.then(async (t) => {
            if (t.phase !== "settled") return; // the land failed: it has already said so
            // …and "settled" means the queue turn ended without exceptions,
            // not that the work landed: a `skipped` land arrives here looking
            // the same. Only what main confirmed is pushed.
            const landedNow = svc.get(taskId, { projectId })?.task;
            if (landedNow?.landingState !== "landed") {
              svc.addComment({
                taskId, author: "system",
                content: "Pubblicazione NON eseguita: il land non è arrivato su main, quindi non c'è niente di nuovo da spingere.",
              });
              const cur0 = svc.get(taskId, { projectId })?.task;
              if (cur0) broadcastToAll({ type: "task:updated", projectId, task: cur0 });
              return;
            }
            const pub = await publishProject(projectId);
            svc.addComment({
              taskId, author: "system",
              content: pub.ok
                ? `Pubblicato: push di \`${pub.branch}\` su origin (deploy CI dove configurato).`
                : `Pubblicazione FALLITA: ${pub.error}. Il merge locale (se avvenuto) resta. Ripeti la pubblicazione col bottone Pubblica.`,
            });
            const cur = svc.get(taskId, { projectId })?.task;
            if (cur) broadcastToAll({ type: "task:updated", projectId, task: cur });
          });
          const queued = svc.get(taskId, { projectId })?.task ?? gated.task;
          return reply({ ...queued, landing: ticket }, 202);
        }
        // AN AGENT STOPPED ON ITS QUESTION is waiting for this very answer: a resume would sit behind its turn, which
        // ends only when the answer comes. Same door as the comments route. A reviewer's send-back is not a person's answer.
        if (decision === "reject" && comment?.trim() && signer === PERSON_SIGNER) {
          const target = (dispatcher ? svc.boundRootOf(bReview.taskId) : null)?.id ?? bReview.taskId;
          if (pendingRoutedAsk(target)
            && (!routedAskIsConfirmation(target) || !isConfirmReply(comment) || isPersonByInterface(req, ctx.db))
            && answerRoutedAsk(askRouting, target, comment).delivered) {
            svc.addComment({ taskId: bReview.taskId, author: signer, content: comment, projectId: bReview.projectId, origin: actionOrigin });
            const told = svc.get(bReview.taskId, { projectId: bReview.projectId })!.task;
            broadcastToAll({ type: "task:updated", projectId: bReview.projectId, task: told });
            return reply(told);
          }
        }
        // The agent offers "Landa su main" as a quick-reply at delivery; picking
        // it arrives here as a reject-with-that-text. It is not a rejection and
        // not an approval: it is the answer to a question the SYSTEM asked, and
        // the system runs it. The five labels and what each one does live in
        // `interceptBoardAction`, because the drawer draws the same buttons on
        // a card that never reached review and they arrive on the comments
        // route instead of this one.
        {
          const intercepted = await interceptBoardAction(
            {
              svc, dispatcher, broadcast: broadcastToAll, enqueueLand,
              checksRedGate, queueGate, json: reply, by: signer, archiveGate: archiveGate(req, ctx.db, svc, { note: body?.note, signer }),
              teardownTaskBrowserState: opts?.teardownTaskBrowserState,
              stopCardProcesses: opts?.stopCardProcesses,
            },
            { projectId: bReview.projectId, taskId: bReview.taskId },
            comment,
            { force },
          );
          if (intercepted) return intercepted;
        }
        // The rejection text is written HERE first, so the row exists and has
        // an id before the resume that delivers it. `reviewDecision` writes
        // the same comment right after and the author+content dedupe makes
        // that second write a no-op, which is why the review_comment it keeps
        // is untouched.
        let rejectCommentId: string | null = null;
        if (decision === "reject" && comment) {
          try {
            rejectCommentId = svc.addComment({
              taskId: bReview.taskId, author: signer, content: comment,
              projectId: bReview.projectId, origin: actionOrigin,
            }).id;
          } catch { rejectCommentId = null; }
        }
        const prevStatus = svc.get(bReview.taskId, { projectId: bReview.projectId })?.task.status;
        const task = svc.reviewDecision({
          taskId: bReview.taskId, by: signer, decision, comment,
          projectId: bReview.projectId, origin: actionOrigin,
        });
        if (prevStatus !== "done" && task.status === "done") requestCardProcessStop(bReview.taskId);
        broadcastToAll({ type: "task:updated", projectId: bReview.projectId, task });
        // Reject re-kicks the SAME agent tab with the human's feedback (a
        // "Serve te" (needs you) answer routes through here too), so the conversation // allow-italian: quotes the board label
        // resumes instead of a fresh agent spawning. reviewDecision already
        // moved it back to in_progress.
        // A card a NODE delivered is the exception: its run is closed and its work (the branch) lives on
        // that node, so resuming the topic bound to it starts an agent HERE, on this Mac, where the branch
        // is not ("the work is on the node, not here"). It goes back to todo, where the dispatcher launches
        // it again on its node with the thread (the comments route already does this for the same card).
        // The bounce cap can refuse the reject: the card stays in review, with nothing to resume or requeue.
        const sentBack = decision === "reject" && task.status === "in_progress";
        if (dispatcher && sentBack && task.assignedTopicId && !isNodeCard(ctx.machineStore, task)) {
          dispatcher.resume(bReview.taskId, comment ?? "", rejectCommentId ? { commentIds: [rejectCommentId], origin: PERSON } : { origin: PERSON })
            .catch((err) => console.warn(`[Tasks] resume after reject failed for ${bReview.taskId}:`, err));
        } else if (dispatcher && sentBack) {
          // No session to resume: the binding was released (a restart with
          // dispatch off, a requeue) before the human rejected. Left here the
          // card sits in_progress with nobody on it and nothing that will ever
          // claim it: `resume` returns on a missing topic, and the reconcile
          // skips a card with no dispatch chip. Read on 2026-09-04, four cards
          // at once, 40 minutes each before anyone noticed. Back to todo, where
          // the dispatcher claims it fresh with the thread (feedback included).
          try {
            const { task: backInQueue } = requeueUnboundReject(bReview.taskId, bReview.projectId, who);
            return json(backInQueue);
          } catch (err) {
            console.warn(`[Tasks] requeue after unbound reject failed for ${bReview.taskId}:`, err);
          }
        }
        // Approve = ACCEPT the task only (→ done, dependents claimable). It no
        // longer merges/builds/reaps from underneath: landing is now an EXPLICIT step
        // — the agent's "Landa su main" option above, or POST …/land.
        // CLOSED WITHOUT LANDING ON PURPOSE, and the card must be able to say so.
        //
        // An `approve` that does not land leaves the card `unlanded` with a real
        // commit: from outside it is identical to an oversight, so it lights the
        // "not on main" chip and the red counter at the top of the board, forever.
        // Measured on 18/08/2026: three cards closed deliberately (two whose
        // branch carried a duplicate of a gate already on main, one where the
        // other of two cures for the same fault had been chosen), all three
        // counted as debt. A debt nobody means to pay makes the counter of the
        // real ones unreadable.
        //
        // `superseded: true` is an EXPLICIT gesture of the reviewer, not a
        // deduction: nobody can know from the repo whether a branch off main was
        // discarded or forgotten. After it the audit leaves the card alone.
        if (decision === "approve" && body?.superseded === true) {
          try {
            svc.recordLandingState({
              taskId: bReview.taskId, state: "superseded", checkedAt: new Date().toISOString(),
            });
          } catch { /* the decision counts more than its stamp */ }
          // The one review door that says out loud "these branches will never
          // land": the drafts they opened and the branches they pushed go with
          // them, all of them, with no `landed` to spare.
          // A plain approval does not come through here, and must not - its
          // branch still holds work nobody has merged.
          void sweepRemoteDelivery(bReview.projectId, bReview.taskId,
            "Closed by the Topics board: the card was approved as superseded, this branch will not land.")
            .catch((err) => console.warn(`[land] remote cleanup after a superseded approval failed for ${bReview.taskId}:`, err));
        }
        if (dispatcher && decision === "approve" && task.status === "done") {
          dispatcher.onBlockerDone(bReview.taskId);
          // Accepted (not landed): the preview server is no longer needed.
          void opts?.teardownPreview?.(bReview.taskId).catch(() => {});
        }
        // Post-approve deploy PROPOSAL (never automatic): a board with
        // `deployCommand` set gets a comment + "Deploya ora" button here, the
        // same edge `enqueueLandOnDone` watches for the land side. No-op when
        // the board has no command configured.
        if (decision === "approve" && task.status === "done") {
          proposeDeployIfConfigured(bReview.projectId, bReview.taskId);
        }
        return reply(task);
      } catch (e) { return fail(e); }
    }
    return undefined;
  }

  /** POST /api/boards/:projectId/tasks/:taskId/comments. `undefined` = not this route. */
  async function comments(req: Request, pathname: string, method: string, who: FeedbackRequest): Promise<Response | null | undefined> {
    const { signer, actionOrigin } = who;
    // A card an AGENT delivered to review has a pending review approval; one a
    // person moved to review by hand never had a run, so there is nothing to
    // requeue and a comment on it stays a note (tests/e2e/board-comment-live-update).
    const hasPendingDelivery = (taskId: string): boolean => {
      try {
        return !!ctx.db.query(
          "SELECT 1 FROM approvals WHERE task_id = ? AND approval_type = 'review' AND status = 'pending' LIMIT 1",
        ).get(taskId);
      } catch { return false; }
    };

    // The answers to what the card asks while its agent works (KANBAN-ASK-WORKING-01), all of them in one call.
    const bAnswers = matchRoute(pathname, "/api/boards/:projectId/tasks/:taskId/answers");
    if (bAnswers && method === "POST") {
      // Only the interface signs as a person: an agent cannot answer in their place.
      if (signer !== PERSON_SIGNER) return json({ error: "only a person answers a question asked to them", code: "agent_answer_refused" }, 403);
      try {
        const body = (await readJSON(req)) as { answers?: unknown } | null;
        const outcome = answerCardQuestions(
          cardAnswerDeps(ctx, { svc, dispatcher, requeue: (taskId, projectId) => { requeueUnboundReject(taskId, projectId, who); } }),
          { projectId: bAnswers.projectId, taskId: bAnswers.taskId, signer, origin: actionOrigin }, body?.answers,
        );
        return outcome.ok ? json(outcome.task) : json({ error: outcome.error, code: outcome.code }, outcome.status);
      } catch (e) { return fail(e); }
    }

    // How an open question is said, filled in without moving the card, commenting on it or waking its agent.
    const bAsk = matchRoute(pathname, "/api/boards/:projectId/tasks/:taskId/ask-fields");
    if (bAsk && method === "PUT") {
      try {
        const body = await readJSON(req);
        if (!svc.get(bAsk.taskId, { projectId: bAsk.projectId })) return json({ error: "task not found" }, 404);
        const written = writeAskFields(ctx.db, bAsk.taskId, body, signer === PERSON_SIGNER ? "user" : "agent");
        if (!written.ok) return json({ error: written.error, code: written.code }, written.status);
        const task = svc.get(bAsk.taskId, { projectId: bAsk.projectId })?.task;
        broadcastToAll({ type: "task:updated", projectId: bAsk.projectId, task });
        return json(task);
      } catch (e) { return fail(e); }
    }

    const bComments = matchRoute(pathname, "/api/boards/:projectId/tasks/:taskId/comments");
    if (bComments && method === "POST") {
      const body = (await readJSON(req)) as any;
      try {
        let delivery: import('../../shared/task-comment-ack').TaskCommentAcknowledgement['delivery'] = 'note';
        // Only the interface writes a person's row: an agent credential or an unmarked caller never reads as a person's ok.
        const commentAuthor = signer;
        // Read BEFORE the comment is saved: the yes below has to know whether this card was still waiting for one.
        let sightOkWanted: string | null = null;
        // AN AGENT'S YES ON A CARD IN REVIEW IS REFUSED, NOT SAVED. It can never be the sight-ok
        // (only a person's word is), and saved as a plain comment it read as feedback: reject and
        // resume. On 15/12 an "ok" typed from the browser pane sent seven cards back to their agents
        // (card 0f97cbaa). An open question on the card is the exception: there the yes is an answer.
        if (commentAuthor !== PERSON_SIGNER && body?.quiet !== true && isSightOkYes(body?.content)) {
          const card = svc.get(bComments.taskId, { projectId: bComments.projectId })?.task;
          const target = (dispatcher ? svc.boundRootOf(bComments.taskId) : null)?.id ?? bComments.taskId;
          if (card && card.status === "review" && !card.parentTaskId && !isLandedWork(card) && !card.archived && !pendingRoutedAsk(target)) {
            return json({
              error: "an ok written by an agent is not a person's sight-ok: nothing was saved and the card stays in review. Ask the person (ask_user_question with approve_task_ids on the option) or let them write it on the card",
              code: "agent_ok_refused",
            }, 403);
          }
        }
        if (commentAuthor === PERSON_SIGNER && body?.quiet !== true && isSightOkYes(body?.content)) {
          const got = svc.get(bComments.taskId, { projectId: bComments.projectId });
          if (got?.task.status === "review" && !got.task.parentTaskId && !isLandedWork(got.task) && !got.task.archived && !pendingRoutedAsk((dispatcher ? svc.boundRootOf(bComments.taskId) : null)?.id ?? bComments.taskId) && !isPersonByInterface(req, ctx.db)) return json(personOnlyBody("the sight-ok"), 403);
          sightOkWanted = await sightOkHoldOf(got, bComments.taskId, opts?.deliveryFiles);
          // A plain yes on a card in review is never feedback, whether or not the card waited for a sight-ok or a
          // person already decided its land: it lands the card instead of rejecting it and resuming the agent.
          // On 13/12 an "ok" on server-only cards (2e686774, f7778c9f) sent them back to in_progress.
          if (!sightOkWanted && got?.task.status === "review") sightOkWanted = "plain yes";
        }
        // An agent that comes through the board's door is held to the same rule as one in its own session.
        const incomplete = commentAuthor !== PERSON_SIGNER ? commentAskRefusal(body) : null;
        if (incomplete) return json({ error: incomplete, code: "ask_incomplete" }, 400);
        const comment = svc.addComment({
          taskId: bComments.taskId, author: commentAuthor, content: body?.content,
          mentions: Array.isArray(body?.mentions) ? body.mentions : undefined,
          media: filterMedia(body?.media),
          projectId: bComments.projectId, origin: actionOrigin,
          // THE GESTURE BELONGS ON THE ROW, not only in this handler.
          //
          // Until 2026-09-12 `quiet` existed solely as the early return a few
          // lines below: the agent stayed asleep, and the stored row came out
          // identical to a reply. A reader coming back to the thread could no
          // longer tell them apart - and `pendingQuestionComment` stops at the
          // first human word, so a note left under an open question took its
          // buttons away. Card f5805e88.
          quiet: body?.quiet === true,
          // An agent's words are a note between agents unless it says a person
          // must read them (`forPerson`) or it asks with options.
          agentNote: commentAuthor !== PERSON_SIGNER && body?.forPerson !== true,
        });
        if (commentAuthor !== PERSON_SIGNER) storeCommentAsk(ctx.db, bComments.taskId, body, commentAuthor);
        const task = svc.get(bComments.taskId, { projectId: bComments.projectId })?.task;
        broadcastToAll({ type: "task:updated", projectId: bComments.projectId, task });
        // `quiet` = the comment is an ANNOTATION, not a delivery to the agent.
        //
        // Everything after this line exists to GIVE the comment to whoever is
        // working: the answer to an open question, and for a task in review the
        // reject+resume that puts the card back in In Progress. That is the right
        // behaviour for "answer the agent", and it was the only one there was:
        // whoever only wanted to leave a trace of having checked a delivery
        // rejected it without knowing, because the button said "Comment" and did
        // something else.
        //
        // With `quiet` the comment is saved and broadcast (the two lines above
        // stay: the note shows on the card and on every device) and the route
        // stops. No reviewDecision, no resume, whatever the root's state: the
        // quiet gesture is quiet also when the task is in progress or a question
        // is pending, because a note is not the answer to a question nobody said
        // they wanted to close.
        if (body?.quiet === true) return json({ ...comment, delivery }, 201);
        // IS THERE AN OPEN QUESTION ON THIS TASK? Then this comment is the
        // ANSWER, and it goes to whoever is stopped waiting for it, which may be
        // the coordinator or one of its work sessions. Delivering it releases
        // that rendez-vous and the turn restarts by itself: no tab to open, no
        // re-kick.
        //
        // IT LEAVES HERE AND GOES NO FURTHER. The block below is the road of
        // ordinary comments, and for a task in review it goes through
        // `reviewDecision(reject)`: on a session already waiting for this answer
        // that would be a second channel saying the same thing another way, that
        // is, the answer delivered twice.
        //
        // AND THE ANSWER NAMES THE QUESTION. `answerTo` is the id of the
        // comment the person clicked: if that is no longer the open question,
        // the yes is NOT delivered. Without this comparison a consent read on
        // one message sent another - two sessions of one task open two
        // confirmations, and the registry is keyed by TASK. A caller that
        // sends no `answerTo` (an older route, a comment written by hand)
        // answers the open question, which is the only one there can be: a
        // second question on a card that already has a live one is refused
        // upstream.
        //
        // AND A CLICK ON A BLOCK THAT IS NO LONGER ANSWERABLE IS NOT SILENCE.
        // When there is no open question at all, `answerTo` still names a
        // quick-reply block the person could see and press: the rendez-vous
        // behind it died (the send was refused and took its entry, the turn
        // was interrupted) while the comment kept its buttons. Left to fall
        // through, "Conferma" became an ordinary comment that re-kicked the // allow-italian: quotes the button label
        // agent, and the card said nothing - measured, the person had every
        // reason to believe they had confirmed. Decided here, said after the
        // board actions below, which are quick replies of their own.
        let deadQuestionClick = false;
        {
          const root = dispatcher ? svc.boundRootOf(bComments.taskId) : null;
          const target = root?.id ?? bComments.taskId;
          const answerTo = typeof body?.answerTo === "string" ? body.answerTo : undefined;
          const open = pendingRoutedAsk(target);
          const text = typeof body?.content === "string" ? body.content : "", mayConfirm = !isConfirmReply(text) || isPersonByInterface(req, ctx.db); // no signature on a send
          // A MAIL WAITING IN THE REGISTER is answered from its row: after a
          // restart nobody polls for this question any more, and the yes still
          // belongs to the message it was asked about (lib/outbound-mail-ledger.ts).
          if (mayConfirm && !open && answerPendingMailFromThread(answerTo, text)) {
            return json({ ...comment, delivery: 'answered' });
          }
          if (!open && answerTo) {
            deadQuestionClick = pressedADeadQuickReply(
              svc.get(bComments.taskId, { projectId: bComments.projectId })?.comments,
              answerTo,
              text,
            );
          }
          if (open && (mayConfirm || !routedAskIsConfirmation(target))) {
            const outcome = answerRoutedAsk(askRouting, target, String(body?.content ?? ""), { askId: answerTo });
            if (outcome.delivered) return json({ ...comment, delivery: 'answered' });
            if (outcome.stale) {
              // THE CARD SAYS SO. The comment is already saved, so without
              // this line the person clicked "Conferma" and nothing visible // allow-italian: quotes the button label
              // happened: they would believe they had confirmed.
              try {
                svc.addComment({
                  taskId: bComments.taskId,
                  author: "system",
                  content: "Questa risposta era per una domanda che non e' piu' quella aperta su questa card: non e' stata consegnata e non e' partito niente. La domanda aperta adesso e' un'altra.",
                  projectId: bComments.projectId,
                  origin: actionOrigin,
                });
                const updated = svc.get(bComments.taskId, { projectId: bComments.projectId })?.task;
                if (updated) broadcastToAll({ type: "task:updated", projectId: bComments.projectId, task: updated });
              } catch { /* the line is an explanation: it never fails the saved comment */ }
              return json({ ...comment, delivery: 'note' });
            }
          }
        }
        // A SYSTEM LABEL CLICKED FROM THE DRAWER IS AN UPDATE, NEVER A TURN.
        // The quick replies of an open question are now drawn in every column,
        // so «Landa su main» (and the four parked-subtask answers) can arrive
        // on THIS route instead of the review one. Left to fall through, the
        // block below would hand the label's text to the agent and pay a whole
        // turn to move two cards. After `quiet` and after the routed
        // rendez-vous, because both of those are answers to somebody waiting.
        {
          const root = dispatcher ? svc.boundRootOf(bComments.taskId) : null;
          const label = typeof body?.content === "string" ? body.content : "";
          if (isLandActionLabel(label) || isPublishActionLabel(label)) {
            const refused = personsApproval(req, root?.id ?? bComments.taskId);
            if (refused) return refused;
          }
          const intercepted = await interceptBoardAction(
            {
              svc, dispatcher, broadcast: broadcastToAll, enqueueLand,
              checksRedGate, queueGate: approvalCi, json, by: signer, archiveGate: archiveGate(req, ctx.db, svc, { note: body?.note, signer }),
              teardownTaskBrowserState: opts?.teardownTaskBrowserState,
              stopCardProcesses: opts?.stopCardProcesses,
            },
            { projectId: bComments.projectId, taskId: root?.id ?? bComments.taskId },
            typeof body?.content === "string" ? body.content : "",
            { force: body?.force },
          );
          if (intercepted) return intercepted;
        }
        // A PERSON'S YES ON A CARD WAITING FOR THE SIGHT-OK LANDS IT. The comment above is that ok
        // (`hasSightOk` reads it); falling through would reject and resume the agent, whose
        // re-delivery moves `review_at` past it, so the ok never counted (card afc2db15). Same path
        // as the land button: the card stays in review and the land closes it.
        if (sightOkWanted && task && task.status === "review" && !task.parentTaskId && !isLandedWork(task) && !task.archived) {
          const landed = await landAfterPersonOk(bComments.projectId, bComments.taskId, actionOrigin);
          return json({ ...comment, delivery: 'note', ...(landed.landing ? { landing: landed.landing } : {}) }, 201);
        }
        if (deadQuestionClick) {
          try {
            svc.addComment({
              taskId: bComments.taskId,
              author: "system",
              content: DEAD_QUESTION_LINE,
              projectId: bComments.projectId,
              origin: actionOrigin,
            });
            const updated = svc.get(bComments.taskId, { projectId: bComments.projectId })?.task;
            if (updated) broadcastToAll({ type: "task:updated", projectId: bComments.projectId, task: updated });
          } catch { /* the line is an explanation: it never fails the saved comment */ }
          return json({ ...comment, delivery: 'note' });
        }
        // Answering on a STEP is answering the agent: when the subtree's
        // dispatch root sits in review ("needs you"), a human comment anywhere
        // under it re-kicks the same agent tab with the step reference — the
        // specific reply lives on the step's own thread, not necessarily on
        // the main task's. Best-effort: the comment above is already saved.
        try {
          const isStep = !!task?.parentTaskId;
          // A ROOT CARD IN REVIEW WITH NO SESSION TO RESUME is exactly what
          // an unbound `board_review reject` requeues (the `else if` branch
          // on the review route above): either a NODE delivered it
          // (`isNodeCard`, which needs that machine's row to still answer at
          // a `base_url` — a stale local row of this Mac is not a node) or a
          // local session was released before the comment arrived (no
          // `assignedTopicId`). `reviewDecision` settles the pending approval
          // as `rejected` — not the `expired` a plain status patch leaves —
          // and `requeueUnboundReject` is the SAME function the explicit
          // reject calls, so the two paths read the same in the thread. ROOT
          // ONLY: see the `else` below for why a STEP never takes this
          // branch.
          if (dispatcher && !isStep && task && task.status === "review" && !isLandedWork(task) && !task.archived
              && (isNodeCard(ctx.machineStore, task) || (!task.assignedTopicId && hasPendingDelivery(task.id)))) {
            const rejected = svc.reviewDecision({
              taskId: task.id, by: signer, decision: "reject", projectId: bComments.projectId, origin: actionOrigin,
            });
            broadcastToAll({ type: "task:updated", projectId: bComments.projectId, task: rejected });
            if (rejected.status === "in_progress" && requeueUnboundReject(task.id, bComments.projectId, who).queued) delivery = 'queued';
          } else {
            // A human comment on a dispatched task is DELIVERED to the agent, not
            // left as an unread note. Two live cases, both through resume():
            //  • review       → the agent is waiting: reject-with-text re-kicks it;
            //  • in_progress   → the agent is working: resume() BUFFERS the message
            //    mid-turn (pendingResume) and hands it over at the next turn
            //    boundary; if idle it continues immediately. This is the
            //    Claude-Code steering path — add a message while it runs and it
            //    picks it up.
            // …UNLESS THAT CARD IS ALREADY ON MAIN. The reject that re-kicks the
            // agent also wipes `landing_state`, so a comment on a landed card
            // (or on one of its steps) put an agent back to work over merged
            // content AND made the card stop saying it had landed. The comment
            // is already saved and broadcast above: on a landed card it stays a
            // note, and the card stays in review, where it is approvable.
            // A STEP NEVER REQUEUES ON ITS OWN: nothing dispatches a non-root
            // `todo` (the tick and `onEnterTodo` both read only root cards), so
            // a step with no live session to resume stays a `note` here, never
            // a `queued` that resumes nobody. The only thing a step's comment
            // can wake is its dispatch ROOT (`boundRootOf`, which climbs
            // through parents to the nearest one with a topic) — same target a
            // step's comment already woke before this fix, and the only
            // outcome this branch gives a step: resume the root, or an honest
            // `note` when the root has no topic either.
            const root = dispatcher ? svc.boundRootOf(bComments.taskId) : null;
            if (dispatcher && root && root.assignedTopicId && !isLandedWork(root) && !root.archived
                && (root.status === "review" || root.status === "in_progress")) {
              if (root.status === "review") {
                const rejected = svc.reviewDecision({
                  taskId: root.id, by: signer, decision: "reject", projectId: bComments.projectId, origin: actionOrigin,
                });
                broadcastToAll({ type: "task:updated", projectId: bComments.projectId, task: rejected });
                // Refused by the bounce cap: the comment stays a note.
                if (rejected.status !== "in_progress") return json({ ...comment, delivery }, 201);
              }
              const text = typeof body?.content === "string" ? body.content : "";
              let msg = root.id === bComments.taskId
                ? text
                : `Commento sul tuo sottotask "${(task?.text ?? "").slice(0, 60)}" (id=${bComments.taskId}): ${text}`;
              // Attachments ride along as disk paths — the agent reads them
              // directly (screenshots, docs, mockups the human dropped in).
              if (comment.media.length) msg += `\nAllegati (file su disco, leggili): ${comment.media.join(" ")}`;
              // The envelope carries the id of the comment it delivers: those
              // words are already a row in the thread, and the anchor is what
              // lets a reader draw them once instead of twice.
              dispatcher.resume(root.id, msg, { commentIds: [comment.id], origin: PERSON })
                .catch((err) => console.warn(`[Tasks] resume after comment failed for ${root.id}:`, err));
              delivery = 'queued';
            }
          }
        } catch { /* the root may have moved meanwhile */ }
        return json({ ...comment, delivery }, 201);
      } catch (e) { return fail(e); }
    }
    return undefined;
  }

  return { review, comments };
}
