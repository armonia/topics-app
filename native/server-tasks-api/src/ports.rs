//! What the routes need from the rest of the server: the only door to it.
//!
//! Every method names, in its doc, the TypeScript it stands for. Arguments and
//! answers are the values as that code passes them (camelCase keys, `null` for
//! `null` and `undefined`). None of it is translated here: each belongs to
//! another voice of `ownership.json`, and the integrator wires it.

use serde_json::Value;
use topics_server_core::Db;

/// An error thrown by a neighbour, with what the routes read of it.
#[derive(Debug, Clone, Default)]
pub struct PortError {
    /// The class of the error: `TaskServiceError`, `ScheduledCardsError`, `WaitRefused`, `PrWaitRefused`, ...
    pub name: String,
    pub message: String,
    /// `TaskServiceError.code` or the SQLite code.
    pub code: Option<String>,
    /// `ScheduledCardsError.status`.
    pub status: Option<u16>,
}

impl PortError {
    pub fn new(message: impl Into<String>) -> Self {
        Self { name: "Error".into(), message: message.into(), ..Self::default() }
    }
}

impl std::fmt::Display for PortError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for PortError {}

pub type Answer = Result<Value, PortError>;

/// The work of one preview leg: what `previewGate.leg`'s `run` does.
pub type PreviewRun = Box<dyn FnOnce() -> Value + Send + 'static>;

macro_rules! ports {
    ($( $(#[$doc:meta])* fn $name:ident($($arg:ident),*); )*) => {
        /// The neighbours of the task routes.
        pub trait Ports: Send + Sync + 'static {
            /// Bun's database, for the reads these files do themselves.
            fn db(&self) -> &Db;
            /// `previewGate.leg(taskId, {commit: null, legMs, run})` of `services/checks-gate.ts`,
            /// with `maxConcurrent = checksLanes() * 4`: `{pending: true}`, `{ok, comment}` or `null`.
            /// A leg in flight must count as running for `settle_delivery` (`registerDeliveryGate`).
            fn preview_leg(&self, task_id: &str, leg_ms: i64, run: PreviewRun) -> Answer;
            $( $(#[$doc])* fn $name(&self, $($arg: Value),*) -> Answer; )*
        }

        /// Every neighbour but the two above behind one function: how the tests
        /// and the parity driver stand in for the server.
        pub struct Forward<F> {
            pub call: F,
            pub db: Db,
        }

        impl<F> Ports for Forward<F>
        where
            F: Fn(&str, Vec<Value>) -> Answer + Send + Sync + 'static,
        {
            fn db(&self) -> &Db {
                &self.db
            }
            /// No gate here: the run finishes within its own leg.
            fn preview_leg(&self, _task_id: &str, _leg_ms: i64, run: PreviewRun) -> Answer {
                Ok(run())
            }
            $( fn $name(&self, $($arg: Value),*) -> Answer { (self.call)(stringify!($name), vec![$($arg),*]) } )*
        }

        /// The names of the forwarded neighbours.
        pub const NAMES: &[&str] = &[$(stringify!($name)),*];
    };
}

ports! {
    // ── Constants ──
    /// The string and list constants of `shared/*` and `services/*` the routes repeat, by their TS names.
    fn constants();

    // ── TaskService (`services/tasks.ts`, crate server-tasks) ──
    /// `svc.get(id, {projectId}?)`: `{task, comments, children, ...}` or `null`.
    fn svc_get(task_id, project_id);
    fn svc_list(input);
    /// `JSON.stringify(svc.list(input).map(toProjectListTask))`, as a string.
    fn svc_project_list_json(input);
    fn svc_count_done(input);
    fn svc_chain_check();
    fn svc_create(input);
    fn svc_update(input);
    fn svc_add_comment(input);
    fn svc_set_labels(input);
    fn svc_bind_topic(input);
    fn svc_task_id_of_topic(topic_id);
    fn svc_get_global_auto_dispatch();
    fn svc_set_global_auto_dispatch(on);
    fn svc_get_global_cap();
    fn svc_set_global_cap(patch);
    fn svc_get_checks_mem_floor_gb();
    fn svc_set_checks_mem_floor_gb(gb);
    fn svc_get_spend_caps();
    fn svc_agent_spend();
    /// `machinePayment()` of `providers/machine-payment.ts`: a string.
    fn machine_payment();
    fn svc_set_spend_caps(patch);
    fn svc_get_board_settings(project_id);
    fn svc_update_board_settings(project_id, patch);
    fn svc_defer_for_wait(input);
    fn svc_record_checks(input);
    fn svc_restore(input);
    fn svc_release(input);
    fn svc_move_to_project(input);
    fn svc_merge(input);
    fn svc_review_decision(input);
    fn svc_set_delivery_branch(task_id, branch);
    fn svc_record_landing_state(input);
    /// `tasks.keep_remote_branch` (LAND-36): `{taskId, keep}`.
    fn svc_keep_remote_branch(input);
    fn svc_begin_deploy(input);
    /// `readGivenAnswers(raw) !== null` (`services/card-answers.ts`).
    fn answers_are_given(raw);
    /// `questionsAnswered(db, taskId, given)` (`services/card-questions.ts`): the questions, or `null` when one is no longer open.
    fn svc_questions_answered(task_id, given);
    /// `recordAnswers(db, given, commentId)`: the id its comment takes, or `null` when somebody answered first.
    fn svc_record_answers(task_id, given);
    fn svc_propose_deploy(input);
    fn svc_finish_deploy(input);
    fn svc_assert_archivable(input);
    fn svc_check_archive_owner_quote(input);
    fn svc_detach_open_children(input);
    fn svc_archive(input);
    fn svc_bound_root_of(task_id);
    fn svc_board_project_for_topic(topic_id);
    fn svc_set_url_probe_status(input);

    fn svc_set_dispatch_state(task_id, state);

    // ── Who does each step (`services/step-owners.ts`) ──
    fn owners_board_choices(project_id);
    fn owners_set_board_choice(project_id, step, owner);
    fn owners_card_choice(task_id, step);
    /// `cardOwners(db, id, boardAutoMerge).work`.
    fn owners_work_of(task_id, board_auto_merge);
    /// `setCardChoice`: `{cardId, step, owner, actor, quote}`.
    fn owners_set_card_choice(input);
    /// `takeCard`: `false` when somebody already held the card.
    fn owners_take(task_id, actor, quote);
    fn owners_held_since(task_id);
    /// `giveCardBack`: `false` when nobody had taken it.
    fn owners_give_back(task_id, actor);
    fn owners_review_ok(task_id, commit);

    // ── Fan-out attempts (`services/task-attempts.ts`) ──
    fn attempts_list(task_id);
    fn attempts_get(attempt_id);
    fn attempts_running_count(task_id);
    fn attempts_select(task_id, attempt_id);

    // ── Dispatcher (`services/task-dispatcher.ts`). `host_has("dispatcher")` says whether there is one. ──
    fn dispatcher_on_enter_todo(project_id, task_id);
    fn dispatcher_on_leave_todo(task_id);
    fn dispatcher_on_blocker_done(task_id);
    fn dispatcher_on_enter_review(task_id);
    /// `dispatcher.resume(id, message, opts)`: STARTS it and returns, never waits for the turn.
    fn dispatcher_resume(task_id, message, opts);
    /// `dispatcher.deliverAnswers(id)`: STARTS it and returns.
    fn dispatcher_deliver_answers(task_id);
    /// `dispatcher.deferWait(id, reason, minutes, by, deadline, untilTaskId)`.
    fn dispatcher_defer_wait(task_id, reason, minutes, by, deadline, until_task_id);
    /// `cancelRemoteRun`: STARTS the cancel of the run on another machine and returns.
    fn dispatcher_cancel_remote_run(task_id);
    fn dispatcher_busy_count();
    fn dispatcher_admission_preview(board);
    fn dispatcher_node_status();
    /// `nodeRunDoing(taskId)`: what a run on another machine is doing, or `null`.
    fn dispatcher_node_run_doing(task_id);
    /// `dispatchWork()`, or `null` without a dispatcher.
    fn dispatcher_dispatch_work();
    /// `memoryQueueSnapshot()`, or `null` without it.
    fn dispatcher_memory_queue_snapshot();
    /// `nightStatus(projectId)`, or `null` without it.
    fn dispatcher_night_status(project_id);
    fn dispatcher_admission_holds();
    /// Is the queue held because the computer is hot? `null` without a dispatcher.
    fn dispatcher_heat_holds();
    /// `startAnyway(projectId, taskId)`: `{ok, code?}`, or `null` without it.
    fn dispatcher_start_anyway(project_id, task_id);

    // ── Host options (`TasksRouterOpts`) ──
    /// Is this optional door wired? `dispatcher`, `workspaceDir`, `scheduledCards`, `preparePreview`,
    /// `hooks`, `taskCheckoutRef`, `taskStrayBranches`, `taskWorkRef`, `taskPublishBranch`,
    /// `taskWorktreeDirtProbe`, `taskReleasedDeliverySafe`, `namingProvider`, `mailWaits`,
    /// `prWaits`, `deleteTaskWorktree`, `taskBranchStatus`, `integrationRepo`.
    fn host_has(name);
    fn list_project_dirs();
    fn workspace_dir();
    fn worktree_ready(project_id);
    /// `stopCardProcesses`, `teardownPreview`, `stopTopicProcesses`, `after_delivery` and
    /// `prepare_preview` of a fan-out pick are started by the port, which returns at once.
    fn stop_card_processes(card_id);
    fn teardown_task_browser_state(task_id);
    fn teardown_preview(task_id);
    /// `opts.stepTimeoutMs`, `null` for the default.
    fn step_timeout_ms();
    /// Waited for when `opts.explain` is set (the manual recapture) or from a delivery leg.
    fn prepare_preview(task_id, opts);
    fn task_model_snapshot();
    /// The `task-deliver` hook: `{ok, reason?}` or `"timeout"`.
    fn hooks_task_deliver(payload, timeout_ms);
    /// `{cwd, commit}`, `null` or `"timeout"`; a failure reads as `null`.
    fn task_checkout_ref(task_id, timeout_ms);
    /// `opts.repoRootFor(args)`, `null` when absent.
    fn repo_root_for(args);
    fn task_stray_branches(task_id, timeout_ms);
    fn task_work_ref(task_id, timeout_ms);
    fn task_publish_branch(task_id, timeout_ms);
    /// `svc.unpublishedDelivery`: the refusal, `null` or `"timeout"`.
    fn task_unpublished_delivery(task_id, project_id, summary, timeout_ms);
    fn task_worktree_dirt_probe(task_id, timeout_ms);
    fn task_has_branch_attempt(task_id);
    /// `true` only when read: a branch worktree, clean, with no commit of its own. Or `"timeout"`.
    fn task_left_nothing(task_id, timeout_ms);
    fn task_released_delivery_safe(task_id, project_id, timeout_ms);
    fn task_branch_status(task_id);
    /// `taskMergedPrNote`: why the branch is `unmerged` although its pull request was merged, or `null`.
    fn task_merged_pr_note(task_id);
    fn delete_task_worktree(task_id);
    fn integration_repo(task_id);
    /// `readPrChecksNow(repo, branch)`: `{kind, head?, name?}`.
    fn read_pr_checks_now(repo, branch);
    /// `closeDelivery ?? closeCiDraft`: `{pr, branchDeleted, problems}`, `null` on a throw.
    fn close_delivery(input);

    // ── Request identity and people ──
    /// `ctx.requestIdentity(req)` is on the request; this is `resolvePrincipals(db, deviceId)`: `{list, personId}`.
    fn resolve_principals(device_id);
    fn readable_task_ids(principals);
    fn level_for(principals, task_id);
    /// The comments of a card with their senders as `partyForGuest` gives them to these principals.
    fn comments_for_guest(principals, comments);
    fn meets_level(level, needed);
    fn live_agent_start_capability(principals, project_id);
    fn queue_delegated_run(input);
    /// `resolveRequestSigner(req, db).author`.
    fn request_signer(headers);
    fn is_verified_person(headers);
    fn is_person_by_interface(headers);
    fn person_only_body(what);
    /// `sessionProof(req, topicsHome(), sessionKey)`: `valid` | `invalid` | `absent`.
    fn session_proof(headers, session_key);
    fn stop_cause_of(headers, header_value);
    fn resolve_created_by(headers, body);
    fn resolve_created_source(headers, body);
    fn known_topic_id(topic_id);

    // ── Topics, streams, stores (`ctx`) ──
    fn topic_by_session_key(session_key);
    fn topic_by_id(topic_id);
    /// `archiveTopicFully` for a discarded attempt, under the `attempt-reap` reason,
    /// with its turn checkpoints: every step of an archive, never a list of its own.
    fn archive_topic_fully(topic_id);
    fn stream_of(session_key);
    fn message_by_id(message_id);
    /// `ctx.isStreaming(sk)?.messageId ?? null`.
    fn streaming_message_id(session_key);
    fn machine_get(machine_id);
    /// `machineStore?.upsertLocal().id ?? null`.
    fn machine_upsert_local_id();
    /// `isNodeCard(machineStore, task)`.
    fn is_node_card(task);
    fn worktree_get(worktree_id);
    fn worktree_delete(worktree_id);
    /// `projectStore.get(id)?.path ?? null`.
    fn project_store_path(project_id);
    fn terminal_session_cwd(session_key);
    fn is_global_orchestrator_session(session_key);
    fn eligible_global_orchestrator(session_key);
    fn is_path_allowed(path);
    fn file_exists(path);
    /// `statSync(path).size`, `null` on a throw.
    fn file_size(path);
    fn image_shape_of(path);
    fn is_blank_like_image(shape);
    fn is_previewable_path(path);

    // ── Pure readers of `shared/*` ──
    fn project_id_for_path(path);
    fn resolve_board_path(pathname);
    fn cap_mode(cap);
    fn budget_share(cap);
    fn to_feed_task(tasks);
    fn select_task_session_peek(task, messages, tool_name, stream);
    fn remote_session_peek(task, doing);
    fn decode_memory_queue_ref(reference);
    fn is_task_label(label);
    fn normalize_labels(labels);
    fn find_duplicate_groups(tasks);
    fn board_autonomy(project_id);
    fn attempt_stat(attempt);
    fn attempt_has_work(attempt);
    fn has_code_to_land(task);
    fn is_landed_work(task);
    fn is_land_action_label(text);
    fn is_publish_action_label(text);
    fn comment_asks_human(content);
    fn is_agent_author(author);
    fn awaits_human(task);
    /// `pendingQuestion(comments)` and `isThreadSpeech`: `{question, lastSpeech}`.
    fn review_ready_reading(comments);
    fn archived_sentence(comments);
    fn pressed_a_dead_quick_reply(comments, answer_to, text);
    /// `superseded`, `answered` or `null`; `yes` is a sight-ok the board would act on.
    fn stale_answer(comments, answer_to, text, yes);
    fn offers_pending(comments, text);
    fn button_of(comments, id, text);
    fn resumes_nobody(comments, text);
    fn ci_evidence_names_a_job(cmd);
    fn is_fallback_engine(value);
    fn is_reminder_sync_source(source);
    fn ask_class_refusal(ask, raw_class, reserved);
    /// `restartAskRefusal(text)`.
    fn restart_ask_refusal(text);
    /// The rule of a question for a person (`tasks/ask-fields.ts`), on a PATCH, a delivery and a comment's body.
    /// `asked` is `{card, asker}` of an agent, which hears what is wrong once (`ask_once.rs`), or null for a person.
    fn ask_patch_errors(asked, patch);
    fn delivery_ask_refusal(asked, body);
    fn comment_ask_refusal(asked, body);
    /// A comment that asks with no answers to press, as the thread keeps a question; else null.
    fn comment_as_question(body);
    fn parse_ask_class(raw);
    fn parse_requires(raw);
    /// `Date.parse(s)` in ms, `null` for NaN.
    fn parse_date(text);
    fn is_task_model_current(model, snapshot);
    fn stale_task_model_error(model, snapshot);
    fn is_stale_model_change(model, current);

    // ── Board services ──
    fn confirm_card_origin(input);
    /// `storeCommentAsk` and `writeAskFields` (`tasks/ask-fields.ts`).
    fn store_comment_ask(task_id, body, by);
    fn write_ask_fields(task_id, body, by);
    fn absorb_repeated_request(input, opts);
    fn gate_automation_card(input);
    // `card-cure-project.ts`: a fault card is born where its cure is.
    fn place_cure_card(input);
    fn record_fault_reporter(input);
    /// `{task, movedFrom?, absorbed?}`, `null` when nothing moves.
    fn settle_cure_card(task_id);
    /// `{taskId, projectId}` for a fault card, `null` for any other.
    fn fault_card_target(task_id);
    fn has_several_reporters(task_id);
    fn hold_automated_close(input);
    fn is_automation_creator(created_by);
    fn note_and_wire_blocker(input);
    fn topic_is_node_run(topic_id);
    fn resolve_reserved_ask_classes();
    fn title_better(task);
    fn invalidate_probe_cache(url);
    fn probe_url(url);
    fn decide_post_land_reap(input);
    fn capture_delivery(task_id);
    /// `captureDelivery` bounded to `ms`: `false` while it is still running.
    fn capture_delivery_within(task_id, ms);
    fn clamp_leg_ms(raw);
    fn run_checks_gate(task_id, project_id, leg_ms);
    fn remember_delivery(task_id, pathname, body);
    fn forget_delivery_memo(task_id);
    fn settle_delivery(task_id);
    fn clear_checks_wait(task_id);
    /// `svc.agentBarred`: a person holds the card or its step.
    fn agent_barred(task_id);
    /// `bouncesSinceHuman(comments)`.
    fn delivery_bounces(comments);
    fn tell_chat_about_checks_wait(session_key, topic_id, task_id, project_id, task);
    fn preview_forget(task_id);
    fn parked_edge_event(task);
    fn record_path_event(task_id, event);
    fn resolve_task_id_ref(reference, scope);
    /// The name of the store project whose folder is this board; `null` when none is.
    fn project_name_of_board(board_id);
    fn is_merge_wait_after_failed_land(comments, reason);
    /// `{mode, cards, divergences}` of the card reconciler on one board.
    fn reconciler_view(project_id);
    fn reconciler_set_mode(project_id, mode);
    /// `createLedger(db).pulls()`: ready pull requests no card carries.
    fn reconciler_pulls();
    /// `sessionBigCards`: `{status, body}`, `null` for a method it does not serve.
    fn session_big_cards(project_id, method, title, body);
    fn delegated_sight_approvals(project_id);
    fn scheduled_cards_list(project_id);
    fn scheduled_cards_create(input);
    fn scheduled_cards_set_enabled(schedule_id, project_id, enabled);
    fn scheduled_cards_update(schedule_id, project_id, input);
    fn scheduled_cards_remove(schedule_id, project_id);
    fn record_scheduled_notice(card);
    fn propose_link(input);
    fn link_notes(input);
    fn intercept_board_action(input);
    fn pending_routed_ask(task_id);
    fn routed_ask_is_confirmation(task_id);
    fn answer_routed_ask(task_id, text, ask_id);
    fn is_confirm_reply(text);
    fn answer_pending_mail_from_thread(answer_to, text);
    fn is_sight_ok_yes(content);
    /// `sightOkHoldOf(got, id, deliveryFiles, sightDelegationFor(svc, project, id)?)`; no project, no delegation.
    fn sight_ok_hold(got, task_id, delegation_project_id);
    /// `landAfterPersonOk` of `services/person-ok-land.ts`.
    fn land_after_person_ok(project_id, task_id, origin);
    /// `passQueueGate` with `TasksApi::checks_red_gate` and the approval CI gate:
    /// `{response: {status, body}}` or `{force, warning}`.
    fn pass_queue_gate(project_id, task_id, force);
    fn gate_then_load_before_land(project_id, task_id, force);
    fn approve_delivery_guard(task);
    /// `unrecordedWorkReason`: the refusal text, or `null`.
    fn unrecorded_work_reason(task);
    fn landed_on_main(task);
    /// The mail reading tools: `{status, body}` of `handleMailRead`.
    fn mail_read(op, body);
    /// `mailWaitScreenRoutes`: `{status, body}`, `null` when it is not one of its routes.
    fn mail_wait_screen_routes(method, pathname, query);
    fn mail_waits_create(input);
    fn mail_waits_get(wait_id);
    fn mail_waits_cancel(wait_id);
    fn pr_waits_create(input);
    fn pr_waits_get(wait_id);
    fn pr_waits_cancel(wait_id);
    /// `{wait, happened}` of `LocalWaits.create`.
    fn local_waits_create(input);
    fn local_waits_get(wait_id);
    fn local_waits_cancel(wait_id);
    /// The open waits as the screens read them; `null` for every chat.
    fn local_waits_open(session_key);
    fn new_project_parent_dir(known_dirs, workspace_dir);
    fn scaffold_new_project(name, workspace_dir, known_dirs);
    /// `{projects, labelOnly}` of `listPickerProjects(loadRegisteredProjects(db), dirs)`.
    fn list_picker_projects(known_dirs);
    /// `familyLinks(loadFamilyRows(db))`.
    fn project_families();
    fn orphaned_members();
    fn canonical_board_id_for_path(path);
    fn canonical_project_store_id(project_id);
    fn check_dispatch_machine(machine_id, project_path);
    fn parse_review_checks(value);
    fn read_workflow_rules(scope);
    fn read_own_workflow_rules(scope);
    fn write_workflow_rules(scope, patch, now);
    /// The `parse*` of `shared/workflow.ts` for one key (`ciPhase`, `personPaths`, ...): `null` when invalid.
    fn parse_workflow_value(key, value);
    fn dispatch_default_fields();
    fn has_dispatch_default_patch(body);
    fn apply_dispatch_default_patch(body);
    fn dispatch_brakes();
    fn lift_claude_early_stop();
    fn claude_five_hour_utilization();
    fn dispatch_capacity(running, cap);

    // ── Land, publish and diff ──
    fn cut_live_turn(task, reason, cause);
    fn enqueue_land(project_id, task_id, opts);
    fn land_direct(project_id, task_id, opts);
    fn enqueue_land_on_done(project_id, task_id, branch);
    fn hold_done_for_silent_ci(project_id, task_id);
    fn enter_ci_phase(project_id, task_id);
    fn after_delivery(project_id, task_id);
    /// Waits for the queued land of the card to settle: `{phase}` or `null`.
    fn land_when_settled(task_id);
    fn landing_status(task_id);
    fn landing_pending(project_id);
    fn resolve_task_diff_range(input);
    fn diff_file_patch(cwd, range, file, opts);
    fn diff_bundle(cwd, range, include_untracked);
    fn revs_of_range(cwd, range, live);
    /// `serveDiffBlob`: `{status, headers, bodyBase64}`.
    fn serve_diff_blob(range, file, blob);
    /// `runGit(cwd, args, {timeoutMs, env, stdin})`: `{code, stdout, stderr}`.
    fn run_git(cwd, args, timeout_ms, stdin);
    fn list_own_commits(cwd, branch, main_ref);
    fn merge_name_status(outputs);
    /// `runBounded(["bash","-lc",command], {cwd, timeoutMs})`: `{spawnFailed, spawnError, exitCode, stdout, stderr}`.
    fn run_deploy_command(command, cwd, timeout_ms);

    // ── Run leftovers (`lib/run-leftovers.ts`, `providers/session-pids.ts`) ──
    /// `sweepRunLeftovers(path, {spare: [getSessionCliPid(topicKey)]})`: what was found.
    fn sweep_run_leftovers(path, topic_key);
    fn describe_leftovers(found);

    // ── Events ──
    fn broadcast(frame);
}
