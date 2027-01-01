/**
 * Links the channel-retrospectives requirements to the Rust tests that exercise
 * them (cargo runs those in the `channels` CI job; the coverage gate only reads TS).
 * @covers RETRO-01, RETRO-02, RETRO-03, RETRO-04, RETRO-05, RETRO-06, RETRO-07, RETRO-08
 */
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";

const rust = (path: string) => readFileSync(new URL(`../../services/channels/${path}`, import.meta.url), "utf8");

const TESTS: Record<string, string[]> = {
  "src/retro/config.rs": ["the_default_tools_only_read", "off_and_without_chats_by_default"],
  "src/retro/guest.rs": ["a_long_job_keeps_its_two_ends_within_the_limit"],
  "tests/quiet_sessions.rs": [
    "a_quiet_session_is_refused_every_write_and_changes_nothing",
    "a_quiet_session_can_still_read",
    "the_original_chat_keeps_every_command",
  ],
  "tests/retro_diary.rs": [
    "a_question_its_answer_and_an_explicit_send_are_kept_with_the_answers_cut",
    "a_question_that_starts_long_work_belongs_to_its_thread_with_answer_and_outcome",
    "a_plain_question_of_the_channel_follows_no_thread",
    "a_line_already_divided_never_moves_nor_does_a_placeholder_count",
    "off_or_for_a_chat_not_listed_nothing_is_written",
    "a_guest_chat_is_left_out_and_the_log_says_why_once",
    "old_lines_go_away",
    "a_line_longer_than_the_cut_says_so",
    "with_guests_on_their_lines_are_kept_marked_in_and_out",
    "a_database_from_before_the_guests_gains_the_column_and_keeps_its_rows",
  ],
  "tests/retrospectives.rs": [
    "from_the_copy_nothing_leaves_while_the_original_goes_on_answering",
    "a_copy_that_cannot_be_registered_never_gets_a_message",
    "a_chat_on_a_runtime_that_cannot_be_stopped_is_not_copied",
    "a_copy_without_its_short_list_of_tools_never_gets_a_message",
    "the_chat_that_divides_has_no_tools_or_gets_no_message",
    "a_copy_topics_never_answers_for_does_not_hold_the_others",
    "switched_off_nothing_happens",
    "a_guest_chat_gets_no_retrospective",
    "a_thread_waits_for_silence_jobs_and_promises",
    "the_daily_cap_holds_over_the_whole_service",
    "a_chat_at_work_is_tried_again_and_the_job_is_not_lost",
    "a_restart_while_the_copy_is_made_does_not_make_two",
    "a_restart_during_the_answer_asks_nothing_twice",
    "a_job_taken_up_again_is_looked_at_again_with_the_outcome_before",
    "a_copy_that_asks_for_a_decision_stays_open",
    "one_retrospective_a_day_covers_every_ready_job_of_the_chat",
    "a_channel_with_threads_has_its_plain_questions_divided_and_its_long_work_in_the_thread",
    "a_wrong_division_is_asked_once_more",
    "a_division_wrong_twice_is_thrown_away_with_a_line_in_the_log",
    "a_thread_with_its_own_chat_gets_the_question_that_opened_it",
    "a_job_of_guests_never_takes_the_title_of_the_thread",
    "the_copy_is_asked_for_the_period_of_its_jobs_and_only_the_text",
    "guests_and_the_others_of_one_thread_never_share_a_retrospective",
    "a_day_of_guests_and_the_others_is_divided_apart",
    "guests_switched_off_again_are_left_alone",
    "a_guest_chat_with_tools_gets_no_message_and_the_others_go_on",
    "a_guest_chat_is_quiet_before_its_first_message",
    "what_guests_write_stays_inside_its_block_and_within_the_limit",
  ],
};

for (const [file, names] of Object.entries(TESTS)) {
  test(`${file} has the tests of the retrospectives`, () => {
    const source = rust(file);
    for (const name of names) expect(source).toContain(`fn ${name}(`);
  });
}

// The stop stands before every dispatch: moved after one, that road is open again.
test("the check on quiet sessions comes before the compatible command line and the commands", () => {
  const main = rust("src/main.rs");
  const check = main.indexOf("quiet::refusal(");
  expect(check).toBeGreaterThan(0);
  expect(check).toBeLessThan(main.indexOf("compat::main("));
  expect(check).toBeLessThan(main.indexOf('Some("detach-run") if'));
});
