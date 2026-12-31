/**
 * One copy of the server a request can be asked to: a database, the real task
 * service and the fakes of the host. `ports()` is the wiring of `src/ports.rs`
 * to the TypeScript of today, so Bun's router and the Rust crate meet the same
 * neighbours.
 */
import { OPEN_QUESTIONS_DDL } from "../../server/db/test-schema";
import { readGivenAnswers } from "../../server/services/card-answers";
import { questionsAnswered, recordAnswers } from "../../server/services/card-questions";
import { Database } from "bun:sqlite";
import { writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { freshDb, makeCtx } from "../../server/routes/tasks-test-support";
import { createTaskService, commentAsksHuman, isLandActionLabel, isPublishActionLabel, projectIdForPath, AUTO_PROJECT_ID, UNASSIGNED_PROJECT_ID } from "../../server/services/tasks";
import { assertArchiveQuote } from "../../server/services/owner-request";
import { createTasksReap } from "../../server/routes/tasks-reap";
import { createTaskAttemptStore } from "../../server/services/task-attempts";
import { makeSheetWriter } from "../../server/services/delivery-sheet";
import { branchAheadOfMain } from "../../server/services/own-branch";
import { machinePayment } from "../../server/providers/machine-payment";
import { resolveBoardPath } from "../../server/lib/board-alias";
import { capMode, budgetShare, hasCodeToLand, isLandedWork, isThreadSpeech, pendingQuestion, pressedADeadQuickReply, ciEvidenceNamesAJob, TASK_STATUSES, NOTE_ARCHIVED_BY_HUMAN, NOTE_STOPPED_BY_HUMAN, NOTE_UNQUEUED_BY_HUMAN, PARKED_STOPPED, PARKED_WAITED_OUT } from "../../shared/board";
import { formatAttemptStat } from "../../shared/task-attempt";
import { mailWaitScreenRoutes } from "../../server/mail/waits/screen-routes";
import { cardTurnIsLive, fakeScheduledCards } from "./fakes";
import { readableTaskIds, levelFor, meetsLevel } from "../../server/lib/grants-query";
import { liveAgentStartCapability, queueDelegatedRun } from "../../server/lib/delegated-agent-start";
import { computeDispatchCapacity } from "../../server/services/dispatch-capacity";
import { activeFrozenCount } from "../../server/services/budget-governor";
import { swapFrozenCount } from "../../server/lib/swap-freeze-hold";
import { resolveAgentRuntime } from "../../server/services/app-settings";
import { toFeedTask, toProjectListTask } from "../../shared/board-feed";
import { selectTaskSessionPeek } from "../../shared/task-session-peek";
import { decodeMemoryQueueRef } from "../../server/services/dispatch-memory-reference";
import { isTaskLabel, normalizeLabels } from "../../shared/task-labels";
import { bouncesSinceHuman } from "../../server/services/red-bounce";
import { findDuplicateGroups } from "../../shared/task-similarity";
import { faultCardTarget, hasSeveralReporters, holdAutomatedClose, placeCureCard, recordReporter, settleCureCard } from "../../server/services/card-cure-project";
import { attemptHasWork } from "../../shared/task-attempt";
import { awaitsHuman, WORKFLOW_COLUMNS, CI_PHASE_MODES, MAX_PERSON_PATHS, STAGE_CI, parseCiPhase, parsePersonPaths, parseReviewerCovers, parseReviewerModels, parseScheduledReviewMinutes } from "../../shared/workflow";
import { AGENT_AUTHOR, AGENT_AUTHOR_PREFIX, isAgentAuthor } from "../../shared/comment-author";
import { archivedSentence } from "../../shared/card-merge-note";
import { isReminderSyncSource } from "../../shared/agent-card-contract";
import { ASK_CLASSES, askClassRefusal, parseAskClass, restartAskRefusal } from "../../shared/ask-class";
import { askErrorText, askFieldErrors, commentAskRefusal, deliveryAskErrors, sentAnyAskField, sentFromBody, storeCommentAsk, writeAskFields } from "../../server/services/tasks/ask-fields";
import { isFallbackEngine } from "../../shared/fallback-engines";
import { MAX_CHECKS } from "../../shared/board-contract";
import { FRESH_SESSION_NOTE } from "../../shared/task-comment-service";
import { parseRequires } from "../../server/services/machine-capabilities";
import { isStaleModelChange, staleTaskModelError, taskModelIsCurrent } from "../../server/services/task-model-catalog";
import { confirmCardOrigin } from "../../server/services/card-origin-notice";
import { logActivity } from "../../server/db/activity-log";
import { absorbRepeatedRequest, gateAutomationCard, isAutomationCreator, noteAndWireBlocker } from "../../server/services/card-dedupe";
import { topicIsNodeRun, NODE_RUN_CREATE_REFUSAL } from "../../server/lib/node-run-create-gate";
import { resolveReservedAskClasses } from "../../server/services/app-settings";
import { clampLegMs } from "../../server/services/checks-gate";
import { resolveTaskIdRef } from "../../server/lib/task-id-prefix";
import { isMergeWaitAfterFailedLand, MERGE_WAIT_REFUSED } from "../../server/lib/wait-after-failed-land";
import { listDelegatedSightApprovals } from "../../server/services/sight-ok-delegation";
import { proposeLink, linkNotes } from "../../server/services/task-intake";
import { pendingRoutedAsk, routedAskIsConfirmation, DEAD_QUESTION_LINE } from "../../server/services/board-ask-routing";
import { isConfirmReply } from "../../server/lib/outbound-gate";
import { isSightOkYes, sightOkHoldOf, sightDelegationFor } from "../../server/services/visual-ok-gate";
import { landedOnMain } from "../../server/routes/tasks-ci-phase";
import { resolveCreatedBy, resolveCreatedSource, knownTopicId } from "../../server/lib/created-by";
import { resolveRequestSigner, PERSON_SIGNER } from "../../server/lib/request-signer";
import { isPersonByInterface, isVerifiedPerson, personOnlyBody } from "../../server/lib/person-signature";
import { sessionProof } from "../../server/lib/session-token";
import { topicsHome } from "../../server/services/daemon-state";
import { stopCauseOf, STOP_CAUSE_HEADER } from "../../server/lib/abort-cause";
import { isGlobalOrchestratorSession, getEligibleGlobalOrchestratorSessionBySessionKey } from "../../server/services/global-orchestrator-session";
import { resolvePrincipals } from "../../server/lib/principals";
import { isPreviewablePath } from "../../shared/media-kind";
import { MIRROR_KEY_PREFIX } from "../../server/services/task-dispatcher-support";
import { STATIC_RAILS_CHECK, parseReviewChecks } from "../../server/services/review-checks";
import { SPAWN_TIMEOUT } from "../../server/lib/bounded-spawn";
import { PERSON } from "../../server/services/turn-gate";
import { readWorkflowRules, readOwnWorkflowRules, writeWorkflowRules } from "../../server/services/board-workflow";
import { dispatchDefaultFields, hasDispatchDefaultPatch, applyDispatchDefaultPatch } from "../../server/routes/dispatch-defaults";
import { dispatchBrakes, liftClaudeEarlyStop, planUsage } from "../../server/lib/provider-hold";
import { listPickerProjects, loadRegisteredProjects } from "../../server/services/project-display-name";
import { loadBoardFamilyLinks, loadOrphanedMembers } from "../../server/services/project-family-rows";
import { newProjectParentDir } from "../../server/services/project-path-resolver";
import { canonicalBoardIdForPath } from "../../server/lib/board-alias";
import { runBounded } from "../../server/lib/bounded-spawn";
import { runGit } from "../../server/lib/run-git";
import { listOwnCommits, mergeNameStatus } from "../../server/services/own-commits";
import { gitDiffBundle } from "../../server/lib/git-diff-stat";
import { gitDiffFilePatch, serveDiffBlob } from "../../server/services/task-diff-file";
import { resolveTaskDiffRange, revsOfRange } from "../../server/services/task-diff-range";
import { gitRunner } from "../../server/routes/tasks-git";

export interface World {
  db: Database;
  dbPath: string;
  broadcasts: unknown[];
  /** What the host was asked to do. */
  log: unknown[][];
  ctx: any;
  svc: ReturnType<typeof createTaskService>;
  dispatcher: any;
  opts: any;
  /** The optional doors of the host that are wired: what `host_has` answers. */
  doors: Set<string>;
}

export function makeWorld(dir: string, name: string, projectDirs: string[]): World {
  const dbPath = join(dir, `${name}.db`);
  const seed = freshDb();
  // The column the deploy proposal reads, which the route tests' schema leaves out.
  seed.run("ALTER TABLE board_settings ADD COLUMN deploy_command TEXT");
  seed.run("CREATE TABLE grants (subject_type TEXT, subject_id TEXT, resource_type TEXT, resource_id TEXT, level TEXT, granted_at TEXT)");
  seed.run("CREATE TABLE IF NOT EXISTS messages (session_key TEXT, role TEXT, content TEXT, timestamp TEXT, sort_order INTEGER)");
  seed.run(OPEN_QUESTIONS_DDL);
  // A board with no folder is a destination only when somebody configured it.
  seed.run("INSERT OR IGNORE INTO board_settings (project_id, max_agents) VALUES ('contract', 3)");
  writeFileSync(dbPath, seed.serialize());
  const db = new Database(dbPath);
  db.run("PRAGMA foreign_keys = ON");
  db.run("PRAGMA journal_mode = WAL");
  const broadcasts: unknown[] = [];
  const log: unknown[][] = [];
  const ctx = Object.assign(makeCtx(db, broadcasts) as any, {
    // As `server/utils.ts` writes it.
    json: (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } }),
    readJSON: async (req: Request) => { try { return await req.json(); } catch { return null; } },
    machineStore: { get: (id: string) => (id === "m1" ? { id } : null), upsertLocal: () => ({ id: "local" }) },
    projectStore: { get: () => null },
    worktreeStore: { get: () => null },
    activeStreams: new Map(),
    getMessageById: () => null,
    isStreaming: () => null,
    saveSingleTopic: () => {},
    loadUnread: () => ({}),
    saveUnreadEntries: () => {},
    isPathAllowed: (p: string) => p.startsWith("/allowed/"),
    imageShapeOf: () => null,
  });
  const note = (...entry: unknown[]) => void log.push(entry);
  const svc = createTaskService(db, {
    writeDeliverySheet: makeSheetWriter(ctx.APP_DATA_DIR),
    branchAheadOf: branchAheadOfMain,
    listProjectDirs: () => projectDirs,
  });
  const dispatcher = {
    deferWait: (taskId: string, reason: string, minutes?: number, by?: any, mail?: { until: string; waitId: string }, _untilTaskId?: string, keepBranch?: string | null) =>
      svc.deferForWait({ taskId, reason, minutes, by, until: mail?.until, mailWaitId: mail?.waitId, keepBranch }),
    onEnterTodo: (p: string, t: string) => note("enterTodo", p, t),
    onLeaveTodo: (t: string) => note("leaveTodo", t),
    onBlockerDone: (t: string) => note("blockerDone", t),
    onEnterReview: (t: string) => note("enterReview", t),
    resume: async (t: string, message: string) => note("resume", t, message),
    deliverAnswers: async (t: string) => note("deliverAnswers", t),
    busyCount: () => 0,
    admissionPreview: () => null,
    nodeStatus: () => [],
  };
  const doors = new Set(["dispatcher", "preparePreview", "scheduledCards"]);
  const opts: any = {
    listProjectDirs: () => projectDirs,
    scheduledCards: fakeScheduledCards(),
    stopCardProcesses: (id: string) => note("stopCardProcesses", id),
    stopSessionProcesses: (key: string) => note("stopSessionProcesses", key),
    closeDelivery: async (i: { branch: string; closePr: boolean }) => {
      note("closeDelivery", i.branch, i.closePr);
      return { pr: i.closePr ? { number: 7 } : null, branchDeleted: true, problems: [] };
    },
    teardownPreview: async (id: string) => note("teardownPreview", id),
    preparePreview: async (id: string) => note("preparePreview", id),
  };
  return { db, dbPath, broadcasts, log, ctx, svc, dispatcher, opts, doors };
}

const request = (headers: Record<string, string>) => new Request("http://x/", { headers });
const json = (status: number, body: unknown) => ({ status, body });

/** The ports of `src/ports.rs`, over the TypeScript each one names. */
export function ports(world: World): (name: string, args: any[]) => unknown {
  const { db, ctx, dispatcher, opts, log, broadcasts, doors } = world;
  const note = (...entry: unknown[]) => void log.push(entry);
  const svc = world.svc;
  const attempts = createTaskAttemptStore(db);
  const table: Record<string, (...args: any[]) => unknown> = {
    constants: () => ({
      TASK_STATUSES, ASK_CLASSES, WORKFLOW_COLUMNS, CI_PHASE_MODES, MAX_PERSON_PATHS, STAGE_CI, AUTO_PROJECT_ID, UNASSIGNED_PROJECT_ID,
      AGENT_AUTHOR, AGENT_AUTHOR_PREFIX, PERSON_SIGNER, STOP_CAUSE_HEADER, NODE_RUN_CREATE_REFUSAL, MIRROR_KEY_PREFIX, MERGE_WAIT_REFUSED,
      DEAD_QUESTION_LINE, FRESH_SESSION_NOTE, PERSON, MAX_CHECKS, STATIC_RAILS_CHECK, SPAWN_TIMEOUT, PARKED_STOPPED, PARKED_WAITED_OUT,
      NOTE_ARCHIVED_BY_HUMAN, NOTE_STOPPED_BY_HUMAN, NOTE_UNQUEUED_BY_HUMAN,
    }),
    svc_get: (id, projectId) => svc.get(id, projectId ? { projectId } : undefined) ?? null,
    svc_list: (input) => svc.list(input),
    svc_project_list_json: (input) => JSON.stringify(svc.list(input).map(toProjectListTask)),
    svc_count_done: (input) => svc.countDone(input),
    svc_create: (input) => svc.create(input),
    svc_update: (input) => svc.update(input),
    svc_add_comment: (input) => svc.addComment(input),
    svc_set_labels: (input) => svc.setLabels(input),
    svc_task_id_of_topic: (id) => svc.taskIdOfTopic(id),
    svc_get_global_auto_dispatch: () => svc.getGlobalAutoDispatch(),
    svc_set_global_auto_dispatch: (on) => svc.setGlobalAutoDispatch(on),
    svc_get_global_cap: () => svc.getGlobalCap(),
    svc_set_global_cap: (patch) => svc.setGlobalCap(patch),
    svc_get_checks_mem_floor_gb: () => svc.getChecksMemFloorGB(),
    svc_set_checks_mem_floor_gb: (gb) => svc.setChecksMemFloorGB(gb),
    svc_get_spend_caps: () => svc.getSpendCaps(),
    svc_agent_spend: () => svc.agentSpend(),
    machine_payment: () => machinePayment(),
    svc_set_spend_caps: (patch) => svc.setSpendCaps(patch),
    svc_get_board_settings: (id) => svc.getBoardSettings(id),
    svc_update_board_settings: (id, patch) => svc.updateBoardSettings(id, patch),
    svc_defer_for_wait: (input) => svc.deferForWait(input),
    svc_restore: (input) => svc.restore(input),
    svc_release: (input) => svc.release(input),
    svc_move_to_project: (input) => svc.moveToProject(input),
    svc_merge: (input) => svc.merge(input),
    svc_review_decision: (input) => svc.reviewDecision(input),
    svc_assert_archivable: (input) => svc.assertArchivable(input),
    svc_check_archive_owner_quote: ({ taskId, withChildren, note }) => assertArchiveQuote(world.db, taskId, { withChildren: withChildren === true, note: typeof note === "string" ? note : "" }),
    svc_detach_open_children: (input) => svc.detachOpenChildren(input),
    svc_archive: (input) => svc.archive(input),
    svc_bound_root_of: (id) => svc.boundRootOf(id),
    svc_board_project_for_topic: (id) => svc.boardProjectForTopic(id),
    svc_begin_deploy: (input) => svc.beginDeploy(input),
    answers_are_given: (raw) => readGivenAnswers(raw) !== null,
    svc_questions_answered: (id, given) => questionsAnswered(db, id, readGivenAnswers(given)!),
    svc_record_answers: (_id, given) => {
      const commentId = crypto.randomUUID();
      return recordAnswers(db, readGivenAnswers(given)!, commentId) ? commentId : null;
    },

    attempts_list: (id) => attempts.list(id),
    attempts_get: (id) => attempts.get(id),
    attempts_running_count: (id) => attempts.runningCount(id),

    dispatcher_on_enter_todo: (p, t) => dispatcher.onEnterTodo(p, t),
    dispatcher_on_leave_todo: (t) => dispatcher.onLeaveTodo(t),
    dispatcher_on_blocker_done: (t) => dispatcher.onBlockerDone(t),
    dispatcher_on_enter_review: (t) => dispatcher.onEnterReview(t),
    agent_barred: (t) => svc.agentBarred(t),
    delivery_bounces: (comments) => bouncesSinceHuman(comments ?? []),
    task_merged_pr_note: () => null,
    dispatcher_resume: (t, message) => dispatcher.resume(t, message),
    dispatcher_deliver_answers: (t) => dispatcher.deliverAnswers(t),
    dispatcher_busy_count: () => dispatcher.busyCount(),
    dispatcher_admission_preview: () => dispatcher.admissionPreview(),
    dispatcher_node_status: () => dispatcher.nodeStatus(),
    dispatcher_dispatch_work: () => null,
    dispatcher_memory_queue_snapshot: () => null,
    dispatcher_night_status: () => null,
    dispatcher_admission_holds: () => null,
    dispatcher_heat_holds: () => false,
    dispatcher_start_anyway: () => null,

    host_has: (door) => doors.has(door),
    list_project_dirs: () => opts.listProjectDirs(),
    workspace_dir: () => null,
    worktree_ready: () => null,
    step_timeout_ms: () => null,
    stop_card_processes: (id) => opts.stopCardProcesses(id),
    teardown_task_browser_state: () => null,
    teardown_preview: (id) => opts.teardownPreview(id),
    prepare_preview: (id, o) => opts.preparePreview(id, o ?? undefined),
    hooks_task_deliver: (payload) => opts.hooks.run("task-deliver", payload),
    task_checkout_ref: async (id) => (await opts.taskCheckoutRef(id)) ?? null,
    repo_root_for: (args) => opts.repoRootFor?.(args) ?? null,
    task_stray_branches: (id) => opts.taskStrayBranches(id),
    task_work_ref: (id) => opts.taskWorkRef(id),
    task_publish_branch: (id) => opts.taskPublishBranch(id),
    task_unpublished_delivery: (id, project, summary) => svc.unpublishedDelivery(id, project, summary),
    task_worktree_dirt_probe: (id) => opts.taskWorktreeDirtProbe(id),
    task_has_branch_attempt: (id) => opts.taskHasBranchAttempt?.(id) === true,
    preview_forget: () => null,
    remember_delivery: () => null,
    settle_delivery: () => null,
    after_delivery: () => null,
    svc_propose_deploy: (input) => svc.proposeDeploy(input),
    svc_finish_deploy: (input) => svc.finishDeploy(input),
    run_deploy_command: async (command, cwd, timeoutMs) => {
      const r = await runBounded(["bash", "-lc", command], { cwd, stderr: "pipe", env: { ...process.env, GIT_TERMINAL_PROMPT: "0" }, timeoutMs });
      return { spawnFailed: r.spawnFailed, spawnError: r.spawnError ?? null, exitCode: r.exitCode, stdout: r.stdout, stderr: r.stderr };
    },
    close_delivery: (input) => opts.closeDelivery(input),

    attempts_select: (taskId, attemptId) => attempts.select(taskId, attemptId),
    svc_bind_topic: (input) => svc.bindTopic(input),
    cut_live_turn: (task, reason) => {
      const running = attempts.list(task.id).filter((a) => a.state === "running");
      if (!cardTurnIsLive(task, running)) return false;
      dispatcher.onLeaveTodo(task.id);
      for (const a of running) attempts.finish(a.id, { state: "failed", error: reason });
      return true;
    },

    mail_waits_create: (input) => opts.mailWaits().create(input),
    mail_waits_get: (id) => opts.mailWaits().get(id),
    mail_waits_cancel: (id) => opts.mailWaits().cancel(id),
    pr_waits_create: (input) => opts.prWaits().create({ ...input, prNumber: input.prNumber ?? Number.NaN }),
    mail_wait_screen_routes: async (method, pathname, query) => {
      const res = mailWaitScreenRoutes({
        req: new Request(`http://x${pathname}?${new URLSearchParams(query)}`), method, pathname, waits: opts.mailWaits?.() ?? null,
        json: ctx.json, matchRoute: ctx.matchRoute, broadcastToAll: (m) => void broadcasts.push(m),
      });
      return res && { status: res.status, body: await res.json() };
    },

    scheduled_cards_list: (p) => opts.scheduledCards.list(p),
    scheduled_cards_create: (input) => opts.scheduledCards.create(input),
    scheduled_cards_set_enabled: (id, p, on) => opts.scheduledCards.setEnabled(id, p, on),
    scheduled_cards_update: (id, p, input) => opts.scheduledCards.update(id, p, input),
    scheduled_cards_remove: (id, p) => opts.scheduledCards.remove(id, p),
    record_scheduled_notice: () => null,
    task_model_snapshot: () => null,

    resolve_principals: (device) => resolvePrincipals(db, device),
    readable_task_ids: (principals) => readableTaskIds(db, principals),
    level_for: (principals, id) => levelFor(db, principals, "task", id),
    meets_level: (level, needed) => meetsLevel(level, needed),
    machine_upsert_local_id: () => ctx.machineStore.upsertLocal().id,
    live_agent_start_capability: (principals, projectId) =>
      liveAgentStartCapability(db, { principals, projectId, canonicalLocalMachineId: ctx.machineStore.upsertLocal().id }),
    queue_delegated_run: (input) => queueDelegatedRun(db, input),
    dispatcher_defer_wait: (id, reason, minutes, by, mail) => dispatcher.deferWait(id, reason, minutes ?? undefined, by, mail ?? undefined),
    parked_edge_event: () => null,
    request_signer: (headers) => resolveRequestSigner(request(headers), db).author,
    is_verified_person: (headers) => isVerifiedPerson(request(headers), db),
    is_person_by_interface: (headers) => isPersonByInterface(request(headers), db),
    person_only_body: (what) => personOnlyBody(what),
    session_proof: (headers, key) => sessionProof(request(headers), topicsHome(), key),
    stop_cause_of: (headers, value) => stopCauseOf(request(headers), value),
    resolve_created_by: (headers, body) => resolveCreatedBy(request(headers), body),
    resolve_created_source: (headers, body) => resolveCreatedSource(request(headers), body),
    known_topic_id: (id) => knownTopicId(db, id),

    topic_by_session_key: (key) => ctx.getTopicBySessionKey(key),
    topic_by_id: (id) => ctx.getTopicById(id),
    // Bun's own steps for a discarded attempt, so both sides leave the same rows and frames.
    archive_topic_fully: (id) => createTasksReap({ ctx, opts, svc, attempts, broadcastToAll: ctx.broadcastToAll } as never)
      .reapAttemptWorkspace({ taskId: "", topicId: id } as never),
    stream_of: (key) => ctx.activeStreams.get(key) ?? null,
    streaming_message_id: (key) => ctx.isStreaming(key)?.messageId ?? null,
    machine_get: (id) => ctx.machineStore.get(id),
    is_node_card: () => false,
    terminal_session_cwd: () => null,
    is_global_orchestrator_session: (key) => isGlobalOrchestratorSession(db, key),
    eligible_global_orchestrator: (key) => getEligibleGlobalOrchestratorSessionBySessionKey(db, key),
    is_path_allowed: (path) => ctx.isPathAllowed(path),
    file_exists: (path) => ctx.fileExistsSync(path),
    image_shape_of: (path) => ctx.imageShapeOf(path),
    is_previewable_path: (path) => isPreviewablePath(path),

    project_id_for_path: (path) => projectIdForPath(path),
    resolve_board_path: (path) => resolveBoardPath(db, path),
    cap_mode: (cap) => capMode(cap),
    budget_share: (cap) => budgetShare(cap),
    to_feed_task: (tasks) => tasks.map(toFeedTask),
    select_task_session_peek: (task, messages, tool, stream) => selectTaskSessionPeek(task, messages, tool, stream),
    decode_memory_queue_ref: (ref) => decodeMemoryQueueRef(ref),
    is_task_label: (label) => isTaskLabel(label),
    normalize_labels: (labels) => normalizeLabels(labels),
    find_duplicate_groups: (tasks) => findDuplicateGroups(tasks),
    attempt_stat: (a) => formatAttemptStat(a),
    attempt_has_work: (a) => attemptHasWork(a),
    has_code_to_land: (task) => hasCodeToLand(task),
    is_landed_work: (task) => isLandedWork(task),
    is_land_action_label: (text) => isLandActionLabel(text ?? undefined),
    is_publish_action_label: (text) => isPublishActionLabel(text ?? undefined),
    comment_asks_human: (content) => commentAsksHuman(content ?? undefined),
    is_agent_author: (author) => isAgentAuthor(author),
    awaits_human: (task) => awaitsHuman(task),
    review_ready_reading: (comments) => {
      const speech = (comments ?? []).filter(isThreadSpeech);
      return { question: pendingQuestion(comments), isAsk: commentAsksHuman(speech[speech.length - 1]?.content) };
    },
    archived_sentence: (comments) => archivedSentence(comments),
    pressed_a_dead_quick_reply: (comments, to, text) => pressedADeadQuickReply(comments ?? undefined, to, text),
    ci_evidence_names_a_job: (cmd) => ciEvidenceNamesAJob({ cmd }),
    is_fallback_engine: (value) => isFallbackEngine(value),
    is_reminder_sync_source: (source) => isReminderSyncSource(source),
    ask_class_refusal: (ask, cls, reserved) => askClassRefusal(ask ?? undefined, cls ?? undefined, reserved),
    restart_ask_refusal: (text) => restartAskRefusal(text ?? undefined),
    // The same composition as `parseTaskPatch`: an agent's question must come whole, a person's only well formed.
    ask_patch_errors: (agent, patch) => {
      const sent = { options: patch.humanAskOptions, short: patch.humanAskShort, yes: patch.humanAskYes, kind: patch.humanAskKind, topic: patch.humanAskTopic };
      if (agent) return deliveryAskErrors(patch.humanAsk, patch.humanAskClass, sent);
      return sentAnyAskField(sent) && !patch.humanAsk ? [{ field: "human_ask", reason: "these fields say a question: send `human_ask` in the same call" }] : askFieldErrors(sent, false);
    },
    delivery_ask_refusal: (body) => {
      const errors = deliveryAskErrors(body.human_ask ?? body.humanAsk, body.human_ask_class ?? body.humanAskClass, sentFromBody(body));
      return errors.length ? askErrorText(errors) : null;
    },
    comment_ask_refusal: (body) => commentAskRefusal(body),
    store_comment_ask: (taskId, body, by) => (storeCommentAsk(world.db, taskId, body, by), null),
    write_ask_fields: (taskId, body, by) => writeAskFields(world.db, taskId, body, by),
    parse_ask_class: (raw) => parseAskClass(raw),
    parse_requires: (raw) => parseRequires(raw ?? undefined),
    parse_date: (text) => Date.parse(text),
    is_task_model_current: (model, snapshot) => taskModelIsCurrent(model ?? undefined, snapshot),
    stale_task_model_error: (model, snapshot) => staleTaskModelError(model, snapshot),
    is_stale_model_change: (model, current) => isStaleModelChange(model, () => current, undefined),

    confirm_card_origin: (input) => confirmCardOrigin({ db, broadcast: (m: unknown) => broadcasts.push(m), recordActivity: logActivity }, input),
    absorb_repeated_request: (input, o) => absorbRepeatedRequest(svc, input, o),
    gate_automation_card: (input) => gateAutomationCard(svc, input),
    place_cure_card: (input) => placeCureCard(db, svc, input),
    record_fault_reporter: (input) => recordReporter(db, input.taskId, input.taskId, input.fingerprint),
    settle_cure_card: (id) => settleCureCard(db, svc, id),
    fault_card_target: (id) => faultCardTarget(db, id),
    has_several_reporters: (id) => hasSeveralReporters(db, id),
    hold_automated_close: (input) => holdAutomatedClose(db, svc, input, input.bornId),
    is_automation_creator: (by) => isAutomationCreator(by),
    note_and_wire_blocker: (input) => noteAndWireBlocker(svc, input),
    topic_is_node_run: (id) => topicIsNodeRun(db, id),
    resolve_reserved_ask_classes: () => resolveReservedAskClasses(),
    invalidate_probe_cache: () => null,
    probe_url: () => ({ status: "ok", checkedAt: "2026-01-02T03:04:05.000Z" }),
    svc_set_url_probe_status: (input) => svc.setUrlProbeStatus(input),
    capture_delivery: () => false,
    capture_delivery_within: () => true,
    clamp_leg_ms: (raw) => clampLegMs(raw ?? undefined),
    run_checks_gate: () => null,
    forget_delivery_memo: () => note("forgetDeliveryMemo"),
    clear_checks_wait: () => null,
    resolve_task_id_ref: (ref, scope) => resolveTaskIdRef(db, ref, scope ?? undefined),
    project_name_of_board: (boardId) =>
      (db.query("SELECT name, path FROM projects").all() as Array<{ name: string | null; path: string | null }>)
        .find((p) => p.path && projectIdForPath(p.path) === boardId)?.name ?? null,
    is_merge_wait_after_failed_land: (comments, reason) => isMergeWaitAfterFailedLand(comments, reason),
    delegated_sight_approvals: (id) => listDelegatedSightApprovals(db, id),
    record_path_event: () => null,
    propose_link: (input) => proposeLink(input),
    link_notes: (input) => linkNotes(input),
    intercept_board_action: () => null,
    pending_routed_ask: (id) => pendingRoutedAsk(id),
    routed_ask_is_confirmation: (id) => routedAskIsConfirmation(id),
    is_confirm_reply: (text) => isConfirmReply(text),
    answer_pending_mail_from_thread: () => false,
    is_sight_ok_yes: (content) => isSightOkYes(content ?? undefined),
    sight_ok_hold: (got, id, projectId) => sightOkHoldOf(got ?? undefined, id, undefined, projectId ? sightDelegationFor(svc, projectId, id) : undefined),
    pass_queue_gate: () => ({ force: null, warning: null }),
    landed_on_main: (task) => landedOnMain(db, task),
    approve_delivery_guard: (task) => ({ task, refusal: null }),
    unrecorded_work_reason: () => null,
    enter_ci_phase: () => false,
    enqueue_land: (projectId, taskId) => { note("enqueueLand", projectId, taskId); return { taskId, phase: "queued" }; },
    hold_done_for_silent_ci: () => false,
    enqueue_land_on_done: (projectId, taskId) => note("enqueueLandOnDone", projectId, taskId),
    cut_live_turn: () => false,
    landing_status: () => null,
    landing_pending: () => 0,

    new_project_parent_dir: (dirs, workspaceDir) => newProjectParentDir(dirs, { workspaceDir, homeDir: "/nonexistent" }),
    list_picker_projects: (dirs) => listPickerProjects(loadRegisteredProjects(db), dirs),
    project_families: () => loadBoardFamilyLinks(db),
    orphaned_members: () => loadOrphanedMembers(db),
    canonical_board_id_for_path: (path) => canonicalBoardIdForPath(path),
    parse_review_checks: (value) => parseReviewChecks(value),
    read_workflow_rules: (scope) => readWorkflowRules(db, scope),
    read_own_workflow_rules: (scope) => readOwnWorkflowRules(db, scope),
    write_workflow_rules: (scope, patch, now) => writeWorkflowRules(db, scope, patch, now),
    parse_workflow_value: (key, value) => ({
      ciPhase: parseCiPhase, scheduledReviewMinutes: parseScheduledReviewMinutes, reviewerModels: parseReviewerModels,
      reviewerCovers: parseReviewerCovers, personPaths: parsePersonPaths,
    } as Record<string, (v: unknown) => unknown>)[key]!(value),
    dispatch_default_fields: () => dispatchDefaultFields(svc),
    has_dispatch_default_patch: (body) => hasDispatchDefaultPatch(body),
    apply_dispatch_default_patch: (body) => applyDispatchDefaultPatch(svc, body),
    dispatch_brakes: () => dispatchBrakes(),
    lift_claude_early_stop: () => liftClaudeEarlyStop(),
    claude_five_hour_utilization: () => planUsage()?.fiveHour?.utilization ?? null,
    dispatch_capacity: (running, cap) => computeDispatchCapacity(running, undefined, resolveAgentRuntime() === "cli", undefined, {
      share: budgetShare(cap), frozen: activeFrozenCount(), swapFrozen: swapFrozenCount(), resources: capMode(cap) === "resources",
    }),

    run_git: (cwd, args, timeoutMs, stdin) => runGit(cwd, args, { timeoutMs, env: { GIT_TERMINAL_PROMPT: "0" }, ...(stdin != null ? { stdin } : {}) }),
    list_own_commits: (cwd, branch, mainRef) => listOwnCommits(cwd, branch, { mainRef, runGit: gitRunner }),
    merge_name_status: (outputs) => mergeNameStatus(outputs),
    diff_bundle: (cwd, range, untracked) => gitDiffBundle(cwd, range, untracked === null ? undefined : { includeUntracked: untracked }),
    revs_of_range: (cwd, range, live) => revsOfRange(gitRunner, cwd, range, live),
    diff_file_patch: (cwd, range, file, o) => gitDiffFilePatch(cwd, range, file, o),
    resolve_task_diff_range: (input) => resolveTaskDiffRange({ ...input, runGit: gitRunner }),
    serve_diff_blob: async (range, file, blob) => {
      const res = await serveDiffBlob(range, file, blob);
      return { status: res.status, headers: Object.fromEntries(res.headers), bodyBase64: Buffer.from(await res.arrayBuffer()).toString("base64") };
    },
    broadcast: (frame) => void broadcasts.push(frame),
  };
  return (name, args) => {
    const port = table[name];
    if (!port) throw new Error(`parity: the port ${name} has no wiring in world.ts`);
    return port(...args);
  };
}
