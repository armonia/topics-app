/**
 * The channels' reliability measure is a Python script: its own test runs here too,
 * where the spec gate can see the claim.
 *
 * @covers CHANNELS-MUTE-01
 */
import { expect, test } from "bun:test";
import { join } from "node:path";

test("a chat turn is stuck for its silence, not for its length", () => {
  const script = join(import.meta.dir, "../../services/channels/scripts/test_reliability.py");
  const run = Bun.spawnSync(["python3", script]);
  expect(run.stderr.toString()).toBe("");
  expect(run.exitCode).toBe(0);
}, 60_000);
