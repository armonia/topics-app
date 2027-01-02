/**
 * Links the channel-threads requirements to the Rust tests that exercise them
 * (cargo runs those in the `channels` CI job; the coverage gate only reads TS).
 * @covers CHTHREAD-01, CHTHREAD-02, CHTHREAD-03, CHTHREAD-04, CHTHREAD-05, CHTHREAD-07
 */
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";

const rust = readFileSync(new URL("../../services/channels/tests/thread_discorso.rs", import.meta.url), "utf8");

test("each channel-threads requirement has its Rust test", () => {
  for (const name of [
    "follow_ups_in_the_main_channel_continue_the_existing_thread_with_a_pointer",
    "each_question_in_the_main_channel_gets_its_own_thread_on_it_and_tags_the_owner",
    "a_job_progress_line_follows_the_thread_of_its_turn",
    "a_daughter_card_writes_in_the_thread_of_its_mother",
    "closing_a_duplicate_moves_its_jobs_and_stops_the_twin_ones",
    "a_question_gets_no_thread_without_long_work_and_one_with_it",
    "a_short_message_after_a_newer_answer_in_the_channel_stays_there",
    "jobs_registered_after_a_reply_left_in_the_channel_share_one_thread",
    "the_outcome_of_a_job_with_no_thread_goes_to_the_channel",
    "a_cron_round_in_a_channel_without_a_thread_stays_in_the_channel",
  ]) {
    expect(rust).toContain(`fn ${name}(`);
  }
});

const table = readFileSync(new URL("../../services/channels/tests/destination_table.rs", import.meta.url), "utf8");

test("the routing table has the 18/12 recap row, refused so it is split into the work threads", () => {
  expect(table).toContain("fn every_message_lands_where_the_routing_table_says(");
  expect(table).toContain("18/12 outbox 25766");
  expect(table).toContain("lands: Lands::Split");
});

// @covers CHTHREAD-06
test("a thread closed on request keeps its Rust test", () => {
  const src = readFileSync(new URL("../../services/channels/src/channels/discord.rs", import.meta.url), "utf8");
  expect(src).toContain("fn a_close_asked_during_a_turn_happens_after_the_answer_and_holds");
});

// @covers CHTHREAD-07
test("a finished thread closed by itself keeps its Rust tests", () => {
  const src = readFileSync(new URL("../../services/channels/src/status_dots.rs", import.meta.url), "utf8");
  for (const name of [
    "a_finished_thread_of_ours_is_closed_after_a_day_of_silence",
    "an_open_question_or_promise_holds_the_thread_for_a_week",
    "a_thread_of_a_person_or_still_in_use_is_never_closed",
    "a_thread_reopened_by_hand_is_not_closed_at_once",
    "a_message_newer_than_the_cached_copy_keeps_the_thread_open",
    "each_threshold_is_switched_off_by_zero_on_its_own",
    "no_more_than_three_threads_wait_to_be_closed",
    "a_thread_closed_for_silence_is_used_again_by_the_same_work",
    "a_message_after_the_close_was_queued_keeps_the_thread_open",
  ]) {
    expect(src).toContain(`fn ${name}(`);
  }
});
