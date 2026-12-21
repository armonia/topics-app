/**
 * A command row whose stop failed is not held for ever once its process is gone:
 * the sweep closes it, so the `scripts:updated` snapshot stops carrying dead rows.
 *
 * @covers CMDRUN-01
 */
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

const STATE = mkdtempSync(join(tmpdir(), "topics-dead-stop-"));
const previousDataDir = process.env.DATA_DIR;
process.env.DATA_DIR = STATE;
const { settleDeadStopFailedCommands } = await import("./processes-commands");
const { runningScripts } = await import("./processes-state");
afterAll(() => {
  if (previousDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = previousDataDir;
  rmSync(STATE, { recursive: true, force: true });
});

test("a stop-failed command row with a dead pid is closed by the sweep", () => {
  const deadPid = 2_147_000_000;
  runningScripts.set("dead-1", {
    processId: "dead-1", scriptName: "job x", command: "true", projectPath: "/", status: "running",
    pid: deadPid, startedAt: new Date().toISOString(), output: [], outputBytes: 0, proc: null,
    source: "command", cmd: { topicId: null, stopFailed: true, wake: false },
  } as never);
  expect(settleDeadStopFailedCommands()).toBe(true);
  expect(runningScripts.has("dead-1")).toBe(false);
});

test("a stop-failed row whose process is alive stays", () => {
  runningScripts.set("alive-1", {
    processId: "alive-1", scriptName: "job y", command: "x", projectPath: "/", status: "running",
    pid: process.pid, startedAt: new Date().toISOString(), output: [], outputBytes: 0, proc: null,
    source: "command", cmd: { topicId: null, stopFailed: true, wake: false },
  } as never);
  expect(settleDeadStopFailedCommands()).toBe(false);
  expect(runningScripts.has("alive-1")).toBe(true);
  runningScripts.delete("alive-1");
});
