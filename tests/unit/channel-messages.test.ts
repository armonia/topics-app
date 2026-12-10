/**
 * Binds the channel-messages requirements to the Rust tests that prove them: the service tests run in the
 * `channels` CI job (`cargo test --lib`), this file fails when one of them is renamed or removed.
 * @covers CHANNELS-01, CHANNELS-02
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
