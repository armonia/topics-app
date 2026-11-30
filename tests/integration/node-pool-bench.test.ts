/**
 * The permanent node's realign and queue hold live in a Python script (deploy/cloud-node/node-pool),
 * and their bench is Python too: this runs the classes that prove LOSSLESS-03 so that the bench runs
 * in CI and the spec gate sees who covers the requirement. Fake ssh, fake Mac database, temp dirs
 * under /tmp: nothing reaches a real node.
 *
 * @covers LOSSLESS-03
 */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..", "..");
const CLASSES = ["Realign", "LosslessRealign", "DrainIgnoresCardsWithoutATurn", "NodeQueueCommands",
                  "GiroOneWriter", "MacScheme", "QueuedOnPausedBoardDoesNotBlock"];

describe("node-pool bench", () => {
  test("the node realigns without losing seats and its own queue waits for the restart", () => {
    const run = Bun.spawnSync(["python3", "-I", join(ROOT, "deploy/cloud-node/test_node_pool.py"), ...CLASSES], {
      cwd: ROOT,
      stdout: "pipe",
      stderr: "pipe",
    });
    const err = run.stderr.toString();
    // unittest writes its summary to stderr: on a red the failing tests are in the message
    expect(err.split("\n").filter((l) => /^(FAIL|ERROR):/.test(l)).join("\n")).toBe("");
    expect(run.exitCode).toBe(0);
    expect(err).toMatch(/\nOK\s*$/);
  }, 120_000);
});
