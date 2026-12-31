import { describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { aiBridgeDaemonLaunch } from "../../scripts/lib/bridge/ai-bridge-daemon-argv";
import { aiBridgesOfRun, newTestRunId, TEST_RUN_ENV } from "../../scripts/stray-ai-bridges";

/**
 * @covers E2E-ISO-02
 */
// TOPICS_AI_BRIDGE=0 must keep the broker daemon off for the WHOLE server, boot
// sweeps included: a daemon spawned detached outlives the server and the run's
// stray check fails an unrelated shard (#2918, unit 1).
//
// ONE server boot, gated on a signal, not on time. The first version booted the
// server twice (broker on as control, then off) and polled for seconds after
// each: 40 s and a timeout on a CI box at load 16-23. Now:
// - the control is a daemon launched directly, the same way the client does it,
//   which proves the probe sees a real daemon in milliseconds;
// - the off run waits for the `[boot] sweeps:` line. The sweeps that reach the
//   broker run before it and the client spawns synchronously inside them, so a
//   daemon born from a broken switch is already in `ps` when the line prints.
//   Seeing the line also proves the sweeps really ran, so a 0 is not vacuous.

const SWEEPS_DONE = "[boot] sweeps:";

function withRunMarker(runId: string): NodeJS.ProcessEnv {
  return { ...process.env, [TEST_RUN_ENV]: runId };
}

function killDaemons(runId: string): void {
  for (const d of aiBridgesOfRun(runId)) { try { process.kill(d.pid, "SIGKILL"); } catch { /* gone */ } }
}

describe("start-test-server with TOPICS_AI_BRIDGE=0", () => {
  test.skipIf(process.platform === "win32")("the stray probe sees a daemon launched like the client does", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sts-aib-probe-"));
    const runId = newTestRunId();
    const launch = aiBridgeDaemonLaunch();
    const child = spawn(launch.cmd, [...launch.args, "--socket", join(dir, "ai.sock"), "--store-dir", dir, "--parent-pid", String(process.pid)], {
      stdio: "ignore",
      env: withRunMarker(runId),
    });
    try {
      // `ps` shows the argv as soon as the process exists: no wait on the daemon itself.
      let found = aiBridgesOfRun(runId);
      for (let i = 0; i < 50 && found.length === 0; i++) {
        await new Promise((r) => setTimeout(r, 50));
        found = aiBridgesOfRun(runId);
      }
      expect(found.map((d) => d.pid)).toContain(child.pid!);
    } finally {
      child.kill("SIGKILL");
      killDaemons(runId);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test.skipIf(process.platform === "win32")("starts no ai-bridge daemon through the boot sweeps", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "sts-aib-"));
    const runId = newTestRunId();
    const proc = spawn("bash", [resolve(import.meta.dir, "../../scripts/start-test-server.sh")], {
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...withRunMarker(runId),
        BUN_PORT: "13963",
        DATA_DIR: dataDir,
        TOPICS_PTY_SOCKET: join(dataDir, "pty.sock"),
        TOPICS_AI_BRIDGE_SOCKET: join(dataDir, "ai.sock"),
        TOPICS_TEST_SERVER_MAX_AGE_SEC: "60",
        TOPICS_AI_BRIDGE: "0",
      },
    });
    try {
      const sweepsDone = await new Promise<boolean>((done) => {
        let output = "";
        const onData = (chunk: Buffer) => {
          output += chunk.toString();
          if (output.includes(SWEEPS_DONE)) done(true);
          else if (output.length > 64_000) output = output.slice(-1_000);
        };
        proc.stdout!.on("data", onData);
        proc.stderr!.on("data", onData);
        proc.on("exit", () => done(false));
      });
      expect(sweepsDone).toBe(true);
      expect(aiBridgesOfRun(runId)).toEqual([]);
    } finally {
      proc.kill("SIGTERM");
      killDaemons(runId);
      rmSync(dataDir, { recursive: true, force: true });
    }
  }, 60_000);
});
