/**
 * Binds the requirements of long and cut turns on the channels to the Rust tests that prove them
 * (`cargo test` in the `channels` CI job), like `channel-messages.test.ts` does for the others.
 * @covers CHANNELS-LONG-01, CHANNELS-OUTCOME-01
 */
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const SRC = join(import.meta.dir, "../../services/channels/src");

test("a long turn answered once, timed from its cut and past its estimate keeps its Rust tests", () => {
  const read = (name: string) => readFileSync(join(SRC, "../tests", name), "utf8");
  expect(read("joined_answer.rs")).toContain("fn a_joined_question_is_asked_again_unless_a_send_quotes_it");
  expect(read("cut_grace.rs")).toContain("fn a_cut_seen_late_does_not_get_a_whole_grace_again_and_leaves_its_times_in_the_log");
  expect(read("overdue_estimate.rs")).toContain("fn a_turn_past_the_estimate_it_gave_says_it_is_still_working_once");
});

test("the outcome cut by a restart keeps its Rust test and its grace", () => {
  const wake = readFileSync(join(SRC, "../tests/wake.rs"), "utf8");
  const src = readFileSync(join(SRC, "wake.rs"), "utf8");
  expect(wake).toContain("fn the_21_dec_case_a_restart_cut_that_topics_never_resumes_hands_the_result_back_after_the_grace");
  expect(src).toContain("RESUME_GRACE_MS: i64 = 6 * 60_000");
});
