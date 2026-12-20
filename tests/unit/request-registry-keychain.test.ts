/** @covers REQUEST-REGISTRY-01 */
import { expect, test } from "bun:test";

test("registry ingest retries a Keychain timeout and reports persistent lookup failures", () => {
  const result = Bun.spawnSync([
    "python3", "-B", "-m", "unittest", "test_nightly_run.KeychainLookupTest",
  ], {
    cwd: "tools/request-registry/tests",
    stdout: "pipe",
    stderr: "pipe",
  });
  expect(result.exitCode, result.stderr.toString()).toBe(0);
});
