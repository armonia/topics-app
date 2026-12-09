/** @covers CHAT-NTOOL-08 */
import { describe, expect, test } from "bun:test";
import { killGuardReason } from "./kill-guard";
import { decide } from "./permissions";

describe("kill guard: options after the pattern", () => {
  test("refuses pkill -f foo -P 1", () => {
    expect(killGuardReason("pkill -f foo -P 1")).not.toBeNull();
  });
  test("allows pkill -P 1 -f foo", () => {
    expect(killGuardReason("pkill -P 1 -f foo")).toBeNull();
  });
  test("allows clustered and signal forms", () => {
    expect(killGuardReason("pkill -9 -u 1000 node")).toBeNull();
    expect(killGuardReason("pgrep -fl -P 1 sleep")).toBeNull();
    expect(killGuardReason("killall -q node")).toBeNull();
  });
  test("refuses behind wrappers, chains and substitutions", () => {
    expect(killGuardReason("sudo pkill foo -P 1")).not.toBeNull();
    expect(killGuardReason("echo hi && killall node -u 1")).not.toBeNull();
    expect(killGuardReason("echo $(pgrep -f x -P 1)")).not.toBeNull();
  });
  test("ignores other commands that merely mention the word", () => {
    expect(killGuardReason("echo pkill foo -P 1")).toBeNull();
    expect(killGuardReason("grep pkill file -n")).toBeNull();
  });
  test("the native engine's bash is refused at every autonomy level, allowed when well formed", () => {
    for (const level of ["auto-apply", "yolo"] as const) {
      expect(decide("bash", { command: "pkill -f foo -P 1" }, level).allow).toBe(false);
      expect(decide("bash", { command: "pkill -P 1 -f foo" }, level).allow).toBe(true);
    }
  });
});
