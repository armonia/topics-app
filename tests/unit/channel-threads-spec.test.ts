/**
 * Links the channel-threads requirements to the Rust tests that exercise them
 * (cargo runs those in the `channels` CI job; the coverage gate only reads TS).
 * @covers CHTHREAD-01, CHTHREAD-02, CHTHREAD-03, CHTHREAD-04, CHTHREAD-05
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
