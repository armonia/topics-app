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
import { runBounded } from "../../scripts/lib/git/bounded-spawn";
import { refreshClaudeSubscription, readClaudeSubscription, resetClaudeSubscriptionForTests } from "../../scripts/lib/auth/subscription";
import { setKeychainRunnerForTests, hasCredentials, resetKeychainPresenceForTests, refreshKeychainPresence } from "../../scripts/lib/auth/auth";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";

const SERVER = join(import.meta.dir, "..");
/** Modules the heartbeat runs through: the beat itself, the gate it re-reads, and the probe behind it. */
const HEARTBEAT_MODULES = [
  "boot/heartbeat.ts",
  "providers/claude-cloud/gate.ts",
  "providers/claude-cloud/keychain-status.ts",
  // The snapshot the beat broadcasts: refresh → plan labels.
  "providers/snapshot-manager.ts",
  "../scripts/lib/auth/subscription.ts",
];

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

  test("the snapshot's plan read does not ask the Keychain on the loop, and logs the skip", async () => {
    const prevPlatform = process.platform;
    Object.defineProperty(process, "platform", { value: "darwin" });
    const prevKc = process.env.TOPICS_CREDENTIALS_KEYCHAIN;
    process.env.TOPICS_CREDENTIALS_KEYCHAIN = "1";
    const warns: string[] = [];
    const origWarn = console.warn;
    console.warn = (...a: unknown[]) => { warns.push(a.join(" ")); };
    let syncCalls = 0;
    resetClaudeSubscriptionForTests();
    // The sync runner must never be asked; the async one is a `security` that sleeps 30 s, cut by a short deadline.
    setKeychainRunnerForTests(
      () => { syncCalls++; return { status: 0, stdout: "", stderr: "" }; },
      async () => {
        const r = await runBounded(["sleep", "30"], { stdout: "pipe", stderr: "pipe", timeoutMs: 1_500 });
        if (r.timedOut) console.warn("[auth] Keychain read skipped: no answer within deadline");
        return { status: r.exitCode, stdout: r.stdout, stderr: r.stderr };
      },
    );
    try {
      let worst = 0;
      let last = performance.now();
      const ticker = setInterval(() => { const n = performance.now(); worst = Math.max(worst, n - last - 50); last = n; }, 50);
      const t0 = performance.now();
      const done = refreshClaudeSubscription();
      expect(performance.now() - t0).toBeLessThan(100);
      readClaudeSubscription(); // the snapshot's synchronous read: memory/files only
      await done;
      clearInterval(ticker);
      expect(worst).toBeLessThan(1_000);
      expect(syncCalls).toBe(0);
      expect(warns.some((w) => w.includes("skipped"))).toBe(true);
    } finally {
      console.warn = origWarn;
      setKeychainRunnerForTests(null);
      resetClaudeSubscriptionForTests();
      Object.defineProperty(process, "platform", { value: prevPlatform });
      if (prevKc === undefined) delete process.env.TOPICS_CREDENTIALS_KEYCHAIN; else process.env.TOPICS_CREDENTIALS_KEYCHAIN = prevKc;
    }
  }, 15_000);

  test("`connected` (hasCredentials) with no credential file does not wait for a hung `security`", async () => {
    const prevPlatform = process.platform;
    Object.defineProperty(process, "platform", { value: "darwin" });
    const prevKc = process.env.TOPICS_CREDENTIALS_KEYCHAIN;
    const prevHome = process.env.HOME;
    const home = mkdtempSync(join(tmpdir(), "hb-connected-"));
    process.env.TOPICS_CREDENTIALS_KEYCHAIN = "1";
    process.env.HOME = home; // the normal Mac: no credential file, the Keychain is the only candidate
    const warns: string[] = [];
    const origWarn = console.warn;
    console.warn = (...a: unknown[]) => { warns.push(a.join(" ")); };
    let syncCalls = 0;
    resetKeychainPresenceForTests();
    setKeychainRunnerForTests(
      () => { syncCalls++; return { status: 0, stdout: "", stderr: "" }; },
      async () => {
        const r = await runBounded(["sleep", "30"], { stdout: "pipe", stderr: "pipe", timeoutMs: 1_500 });
        if (r.timedOut) console.warn("[auth] Keychain read skipped: no answer within deadline");
        return { status: r.exitCode, stdout: r.stdout, stderr: r.stderr };
      },
    );
    try {
      let worst = 0;
      let last = performance.now();
      const ticker = setInterval(() => { const n = performance.now(); worst = Math.max(worst, n - last - 50); last = n; }, 50);
      const t0 = performance.now();
      const answers = [hasCredentials(), hasCredentials()]; // the getter, asked as often as a turn asks it
      expect(performance.now() - t0).toBeLessThan(100);
      expect(answers).toEqual([false, false]);
      await refreshKeychainPresence();
      clearInterval(ticker);
      expect(worst).toBeLessThan(1_000);
      expect(syncCalls).toBe(0);
      expect(warns.some((w) => w.includes("skipped"))).toBe(true);
    } finally {
      console.warn = origWarn;
      setKeychainRunnerForTests(null);
      resetKeychainPresenceForTests();
      rmSync(home, { recursive: true, force: true });
      if (prevHome === undefined) delete process.env.HOME; else process.env.HOME = prevHome;
      Object.defineProperty(process, "platform", { value: prevPlatform });
      if (prevKc === undefined) delete process.env.TOPICS_CREDENTIALS_KEYCHAIN; else process.env.TOPICS_CREDENTIALS_KEYCHAIN = prevKc;
    }
  }, 15_000);

  test("no synchronous spawn remains in the heartbeat modules", () => {
    for (const rel of HEARTBEAT_MODULES) {
      const code = readFileSync(join(SERVER, rel), "utf8").split("\n").filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)).join("\n");
      expect(code, rel).not.toMatch(/spawnSync|execSync|execFileSync/);
    }
  });
});
