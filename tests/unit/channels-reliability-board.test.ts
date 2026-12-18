/**
 * The channel reliability script hands a red threshold to the board: one card per
 * problem, none twice, closed when green again. The scenario lives in the Python
 * test beside the script; this runs it through the real entry point.
 *
 * @covers CHANNELS-04
 */
import { expect, test } from "bun:test";
import { join } from "node:path";

test("a simulated red opens one card per item and green closes it", () => {
  const dir = join(import.meta.dir, "../../services/channels/scripts");
  const run = Bun.spawnSync(["python3", "-I", join(dir, "test_reliability.py")], { stdout: "pipe", stderr: "pipe" });
  expect(`${run.stdout}${run.stderr}`.trim().endsWith("ok")).toBe(true);
  expect(run.exitCode).toBe(0);
});
