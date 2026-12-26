/** @covers TURN-CEILING-02, USAGE-37 */
import { describe, expect, test } from "bun:test";
import { createDetachedLineage, readEnvSessionKey, sessionKeyInEnv } from "./detached-lineage";

const row = (pid: number, ppid: number, command = `p${pid}`) => ({ pid, ppid, command });

describe("what a chat left detached stays on its account", () => {
  test("a process seen under the chat is still its own once reparented to init", () => {
    const lineage = createDetachedLineage(() => null);
    const heads = [{ sessionKey: "topic:a", pid: 10 }];
    expect(lineage.observe([row(10, 1), row(11, 10), row(12, 11)], heads, []).size).toBe(0);
    // The shell ended: 12 hangs off init, and starts a child of its own.
    const after = lineage.observe([row(10, 1), row(12, 1, "p12"), row(13, 12)], heads, []);
    expect(after.get("topic:a")?.sort()).toEqual([12, 13]);
    // The CLI itself gone (chat finished): still the chat's.
    expect(lineage.observe([row(12, 1, "p12")], [], []).get("topic:a")).toEqual([12]);
  });

  test("a process born detached between two readings is named by its environment", () => {
    const lineage = createDetachedLineage((pid) => (pid === 20 ? "topic:b" : null));
    expect(lineage.observe([row(20, 1), row(21, 20), row(30, 1)], [], []).get("topic:b")?.sort()).toEqual([20, 21]);
  });

  test("a recycled pid is not inherited", () => {
    const lineage = createDetachedLineage(() => null);
    lineage.observe([row(10, 1), row(11, 10, "old")], [{ sessionKey: "topic:a", pid: 10 }], []);
    expect(lineage.observe([row(11, 1, "new")], [], []).size).toBe(0);
  });

  test("Topics' own processes never become a chat's, by head or by environment", () => {
    const lineage = createDetachedLineage((pid) => (pid === 10 ? "topic:env" : null));
    const rows = [row(10, 1), row(11, 10), row(12, 11), row(20, 1)];
    const roots = [10, 20];
    // The server registered as a chat's own process, then released: nothing of it stays with that chat.
    lineage.observe(rows, [{ sessionKey: "topic:a", pid: 10 }], roots);
    expect(lineage.observe(rows, [], roots).size).toBe(0);
    // A chat's own process under the server still counts once detached.
    lineage.observe(rows, [{ sessionKey: "topic:b", pid: 11 }], roots);
    expect(lineage.observe([row(10, 1), row(12, 1), row(20, 1)], [], roots)).toEqual(new Map([["topic:b", [12]]]));
  });

  test("the marker is read out of a NUL separated environment", () => {
    expect(sessionKeyInEnv("A=1\0TOPICS_SESSION_KEY=topic:x\0B=2")).toBe("topic:x");
    expect(sessionKeyInEnv("A=1")).toBeNull();
  });

  test.skipIf(process.platform !== "linux" && process.platform !== "darwin")("the live reader finds it on a child", async () => {
    // Not `sleep`: macOS does not show the environment of its own system binaries.
    const child = Bun.spawn([process.execPath, "-e", "await Bun.sleep(5000)"], { env: { ...process.env, TOPICS_SESSION_KEY: "topic:live" } });
    try {
      await Bun.sleep(100);
      expect(readEnvSessionKey(child.pid)).toBe("topic:live");
    } finally { child.kill(); }
  });
});
