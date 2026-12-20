/**
 * THE HEARTBEAT NEVER WAITS FOR A SYSTEM COMMAND.
 *
 * 20/12/2026: the Mac was saturated by an iCloud upload (load 153 on 12 cores), a synchronous
 * `security` call in the beat hung, and the server's single loop stopped for 190 s. Here the command
 * is a fake that does not answer for 30 s: the loop stays free, the beat logs the skip.
 *
 * @covers LOOP-SPAWN-02
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createCloudGate } from "../providers/claude-cloud/gate";
import { cloudCredentialsProbeAsync } from "../providers/claude-cloud/keychain-status";
import { runBounded } from "../lib/bounded-spawn";

const SERVER = join(import.meta.dir, "..");
/** Modules the heartbeat runs through: the beat itself, the gate it re-reads, and the probe behind it. */
const HEARTBEAT_MODULES = ["boot/heartbeat.ts", "providers/claude-cloud/gate.ts", "providers/claude-cloud/keychain-status.ts"];

describe("heartbeat with a system command that does not answer for 30 s", () => {
  test("the loop stays free, and the beat logs the skip", async () => {
    const prevPlatform = process.platform;
    Object.defineProperty(process, "platform", { value: "darwin" });
    const prevDirs = process.env.TOPICS_CLAUDE_CLOUD_CONFIG_DIRS;
    delete process.env.TOPICS_CLAUDE_CLOUD_CONFIG_DIRS;
    try {
      const logs: string[] = [];
      // The fake `security`: a process that sleeps 30 s; the real probe deadline (shortened here) must cut it.
      const fakeRun: typeof runBounded = (_argv, opts) => runBounded(["sleep", "30"], opts);
      const gate = createCloudGate({
        read: () => ({ present: false, locked: false }),
        readAsync: () => cloudCredentialsProbeAsync({ unlocked: () => true, run: fakeRun, timeoutMs: 1_500 }),
        quiet: () => false,
        log: (m) => logs.push(m),
      });

      let worst = 0;
      let last = performance.now();
      const ticker = setInterval(() => { const n = performance.now(); worst = Math.max(worst, n - last - 50); last = n; }, 50);
      const t0 = performance.now();
      gate.recheck(); // the beat: returns at once
      const beatMs = performance.now() - t0;
      await gate.settled();
      clearInterval(ticker);

      expect(beatMs).toBeLessThan(100);
      expect(worst).toBeLessThan(1_000);
      expect(logs.some((l) => l.includes("skipped") && l.includes("timeout"))).toBe(true);
      expect(gate.enabled()).toBe(false);
    } finally {
      Object.defineProperty(process, "platform", { value: prevPlatform });
      if (prevDirs !== undefined) process.env.TOPICS_CLAUDE_CLOUD_CONFIG_DIRS = prevDirs;
    }
  }, 15_000);

  test("no synchronous spawn remains in the heartbeat modules", () => {
    for (const rel of HEARTBEAT_MODULES) {
      const code = readFileSync(join(SERVER, rel), "utf8").split("\n").filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)).join("\n");
      expect(code, rel).not.toMatch(/spawnSync|execSync|execFileSync/);
    }
  });
});
