/**
 * Binds the channel-messages requirements to the Rust tests that prove them: the service tests run in the
 * `channels` CI job (`cargo test --lib`), this file fails when one of them is renamed or removed.
 * @covers CHANNELS-01, CHANNELS-02, CHANNELS-03, CHANNELS-04, CHANNELS-PROGRESS-01, CHANNELS-STEER-01, CHANNELS-STEER-02, CHANNELS-STALE-01, CHANNELS-CONFIRM-01, CHANNELS-05, CHANNELS-ACCESS-01, CHANNELS-UNTAGGED-01, CHANNELS-CLI-01, CHANNELS-CLI-02, CHANNELS-LATER-01, CHANNELS-CHECK-01, CHANNELS-MODEL-01, CHANNELS-LONG-01, CHANNELS-OUTCOME-01, CHANNELS-LATE-01, CHANNELS-JOINED-01, CHANNELS-LAUNCH-READ-01, CHANNELS-PROMISE-01, CHANNELS-GUEST-END-01, CHANNELS-CRONCARD-01
 */
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const SRC = join(import.meta.dir, "../../services/channels/src");

test("the late sub-agent name and the lossless split keep their Rust tests", () => {
  const tick = readFileSync(join(SRC, "tick.rs"), "utf8");
  const outbox = readFileSync(join(SRC, "outbox.rs"), "utf8");
  expect(tick).toContain("fn observe_renames_a_job_registered_without_a_name_once_the_subagent_has_one");
  expect(outbox).toContain("fn long_message_with_fence_and_list_loses_no_line_and_leaves_no_open_fence");
});

test("the three closed channel failures keep their regression tests", () => {
  const file = readFileSync(join(SRC, "../tests/closed_cards_regressions.rs"), "utf8");
  expect(file).toContain("fn the_gap_recovery_rereads_private_chats_seen_as_turns_and_as_stopped_messages");
  expect(file).toContain("fn health_reports_a_whatsapp_message_stuck_in_the_queue_for_over_fifteen_minutes");
  expect((file.match(/#\[(tokio::)?test\]/g) ?? []).length).toBe(3);
});

test("the production guard keeps its probe test and stays wired into engine::call", () => {
  const guard = readFileSync(join(SRC, "prod_guard.rs"), "utf8");
  const engine = readFileSync(join(SRC, "engine.rs"), "utf8");
  expect(guard).toContain("fn engine_call_without_engine_json_hits_the_guard");
  expect(guard).toContain("production request reached the probe");
  expect(guard).toContain("fn home_dir_is_never_the_real_data_folder");
  expect(guard).toContain("fn a_real_secrets_folder_is_refused");
  expect(guard).toContain("fn lookup_never_reaches_the_keychain_in_tests");
  expect(engine).toContain("crate::prod_guard::check_url(url)?;");
});

test("the progress lines that say where the work stands keep their Rust tests", () => {
  const file = readFileSync(join(SRC, "../tests/tick.rs"), "utf8");
  expect(file).toContain("fn a_new_job_in_the_same_thread_keeps_the_name_the_clock_and_the_estimate_of_the_work");
  expect(file).toContain("fn a_quota_error_is_told_as_what_stops_the_work_and_until_when");
  expect(file).toContain("fn a_step_is_what_a_person_reads");
});

test("a records database that does not open keeps its Rust test", () => {
  const file = readFileSync(join(SRC, "../tests/closed_stdout.rs"), "utf8");
  expect(file).toContain("fn a_database_that_does_not_open_is_said_and_does_not_abort");
});

test("the answer to a joined message keeps its Rust test", () => {
  const file = readFileSync(join(SRC, "../tests/steer_reply_after_progress.rs"), "utf8");
  expect(file).toContain("fn the_answer_after_a_joined_message_leaves_as_a_new_message_not_as_an_edit");
});

test("the late final answer that must ring keeps its Rust test", () => {
  const file = readFileSync(join(SRC, "../tests/progress_answer_rings.rs"), "utf8");
  expect(file).toContain("fn an_answer_more_than_a_minute_after_the_first_progress_rings_on_every_channel");
});

test("the six-hour stall threshold and the resume-round grace keep their Rust tests and constants", () => {
  const wake = readFileSync(join(SRC, "../tests/wake.rs"), "utf8");
  const tick = readFileSync(join(SRC, "tick.rs"), "utf8");
  expect(wake).toContain("fn an_agent_silent_for_three_hours_is_not_closed_as_stale");
  expect(wake).toContain("fn a_message_within_a_minute_of_the_stale_closure_is_not_a_return");
  expect(tick).toContain("STALE_STEP_MS: i64 = 6 * 3_600_000");
  expect(tick).toContain("BACK_GRACE_MS: i64 = 2 * 60_000");
});

test("the confirmation shown once and answered from its thread keeps its Rust test", () => {
  const file = readFileSync(join(SRC, "../tests/confirm_in_thread.rs"), "utf8");
  expect(file).toContain("fn a_confirmation_answers_from_its_thread_and_is_shown_once");
});

test("a job that ran to its end and left the list keeps its Rust tests", () => {
  const file = readFileSync(join(SRC, "../tests/tick.rs"), "utf8");
  expect(file).toContain("fn a_finished_command_that_left_the_list_is_not_announced_as_lost");
  expect(file).toContain("fn a_finished_third_attempt_that_left_the_list_gets_no_final_notice");
  expect(file).toContain("fn a_lost_relaunch_is_checked_first_and_stays_silent_when_it_had_its_effect");
});

test("the resume after lost access to Claude keeps its Rust tests", () => {
  const wake = readFileSync(join(SRC, "../tests/wake.rs"), "utf8");
  const quota = readFileSync(join(SRC, "../tests/quota.rs"), "utf8");
  expect(wake).toContain("fn a_job_stopped_by_lost_access_is_handed_over_again_when_access_returns_without_a_nudge");
  expect(quota).toContain("fn lost_access_holds_the_owners_message_and_resumes_without_a_nudge");
  expect(quota).toContain("fn lost_access_never_waits_for_the_hubs_reset_time");
});

test("the untagged message of the owner that nobody would take keeps its Rust tests", () => {
  const file = readFileSync(join(SRC, "../tests/risposte_doppie.rs"), "utf8");
  expect(file).toContain("fn an_untagged_message_of_owner_nobody_would_take_goes_to_jarvis");
  expect(file).toContain("fn when_every_agent_wants_the_tag_only_one_takes_it");
  expect(file).toContain("fn the_tag_still_counts_for_others_and_for_people");
  expect(file).toContain("fn in_a_chat_bound_to_nobody_the_tag_is_still_needed");
  expect(file).toContain("fn a_reply_to_our_agent_that_is_off_goes_to_the_one_left");
});

test("the command line call with no text keeps its Rust tests", () => {
  const file = readFileSync(join(SRC, "../tests/compat.rs"), "utf8");
  expect(file).toContain("fn an_empty_message_is_refused_before_any_turn_starts");
  expect(file).toContain("fn agent_help_prints_usage_and_starts_no_turn");
  expect(file).toContain("fn a_real_message_still_starts_its_turn");
});

test("the outcome that comes after the job was closed keeps its Rust tests", () => {
  const file = readFileSync(join(SRC, "../tests/wake.rs"), "utf8");
  expect(file).toContain("fn the_turns_an_agent_closes_after_its_job_was_closed_still_reach_the_chat");
  expect(file).toContain("fn a_quiet_later_wake_does_not_hide_the_words_before_it_and_a_message_already_sent_is_not_repeated");
  expect(file).toContain("fn an_agent_launched_by_a_quiet_later_wake_at_night_is_registered_and_its_outcome_reaches_the_chat");
  expect(file).toContain("fn an_agent_launched_by_a_wake_in_the_middle_of_a_running_job_is_registered");
});

test("a model family alias keeps its Rust tests and stays passed to the CLI", () => {
  const file = readFileSync(join(SRC, "../tests/engine.rs"), "utf8");
  expect(file).toContain("fn engine_note_names_a_family_as_its_newest_version");
  expect(file).toContain(`(11, "lib:sonnet:", "anthropic/sonnet", "sonnet")`);
  expect(readFileSync(join(SRC, "engine.rs"), "utf8")).toContain(`const FAMILY_ALIASES: [&str; 4] = ["opus", "sonnet", "haiku", "fable"];`);
});

test("the check on a reply to the owner keeps its Rust tests", () => {
  const file = readFileSync(join(SRC, "../tests/follow_up.rs"), "utf8");
  expect(file).toContain("fn a_reply_the_check_refuses_goes_back_to_the_agent_and_only_the_new_one_leaves");
  expect(file).toContain("fn a_refused_reply_still_leaves_when_the_agent_has_nothing_better");
  expect(file).toContain("fn a_check_that_breaks_and_a_guest_turn_let_the_reply_leave");
});

test("a silent address of Discord and the late messages keep their Rust tests", () => {
  const address = readFileSync(join(SRC, "../tests/discord_dead_address.rs"), "utf8");
  const health = readFileSync(join(SRC, "../tests/health.rs"), "utf8");
  expect(address).toContain("fn a_request_passes_a_silent_address_in_a_few_seconds");
  expect(address).toContain("fn a_slow_answer_is_waited_for_beyond_the_ceiling_on_opening");
  expect(address).toContain("fn the_gateway_passes_a_silent_address_in_a_few_seconds");
  expect(readFileSync(join(SRC, "channels/discord.rs"), "utf8")).toContain("fn an_attachment_is_tried_twice_and_a_lost_one_is_named_to_the_agent");
  expect(health).toContain("fn discord_messages_that_enter_late_are_said_once_per_stretch");
});

test("the answer to a message joined to another turn keeps its Rust test", () => {
  const file = readFileSync(join(SRC, "../tests/joined_send.rs"), "utf8");
  expect(file).toContain("fn an_answer_to_a_joined_message_reaches_the_chat_under_the_turn_that_took_it");
});

test("a chat heavier than 10 MB keeps its Rust test", () => {
  const file = readFileSync(join(SRC, "../tests/launch.rs"), "utf8");
  expect(file).toContain("fn a_chat_heavier_than_ten_megabytes_is_still_read");
});

test("the board card of a job that keeps failing keeps its Rust test", () => {
  const file = readFileSync(join(SRC, "../tests/core.rs"), "utf8");
  expect(file).toContain("fn a_cron_alerting_two_days_in_a_row_gets_one_board_card");
});

test("the promised delivery time keeps its Rust test", () => {
  const file = readFileSync(join(SRC, "../tests/promesse.rs"), "utf8");
  expect(file).toContain("fn a_time_said_in_the_evening_for_the_night_or_the_morning_is_a_deadline");
});

test("the end of a guest turn that leaves other programs running keeps its Rust test", () => {
  const file = readFileSync(join(SRC, "../tests/wall_reap.rs"), "utf8");
  expect(file).toContain("fn a_program_whose_own_sandbox_reads_the_whole_folder_stays");
});
