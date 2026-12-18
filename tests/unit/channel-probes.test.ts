/**
 * Binds the channel-probes requirements to the Rust tests that prove them: they run in the `channels` CI job
 * (`cargo test`), this file fails when one of them is renamed or removed.
 * @covers PROBE-01, PROBE-02, PROBE-03, PROBE-04
 */
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const TESTS = join(import.meta.dir, "../../services/channels/tests");

test("the probe scenarios keep their Rust tests", () => {
  const src = readFileSync(join(TESTS, "probe.rs"), "utf8");
  for (const name of [
    "light_probe_is_green_with_everything_on_and_leaves_history",
    "transport_off_raises_the_alarm_with_the_cause_once_then_clears",
    "each_transport_error_reads_back_to_its_cause",
    "full_probe_needs_a_real_turn_and_is_green_when_the_reply_goes_out",
    "without_settings_nothing_is_enabled",
  ]) {
    expect(src).toContain(`fn ${name}`);
  }
});
