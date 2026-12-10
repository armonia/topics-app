import { describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { aiBridgesOfRun, newTestRunId, TEST_RUN_ENV } from "../../scripts/stray-ai-bridges";

/**
 * @covers E2E-ISO-02
 */
// TOPICS_AI_BRIDGE=0 must keep the broker daemon off for the WHOLE server, boot
// sweeps included: a daemon spawned detached outlives the server and the run's
// stray check fails an unrelated shard (#2918, unit 1). The control run with
// the broker on proves the probe does see a daemon when there is one.
async function bootAndCount(port: number, aiBridge: "0" | "1"): Promise<number> {
  const dataDir = mkdtempSync(join(tmpdir(), "sts-aib-"));
  const runId = newTestRunId();
  const proc = spawn("bash", [resolve(import.meta.dir, "../../scripts/start-test-server.sh")], {
    stdio: "ignore",
    env: {
      ...process.env,
      BUN_PORT: String(port),
      DATA_DIR: dataDir,
      TOPICS_PTY_SOCKET: join(dataDir, "pty.sock"),
      TOPICS_AI_BRIDGE_SOCKET: join(dataDir, "ai.sock"),
      TOPICS_TEST_SERVER_MAX_AGE_SEC: "60",
      TOPICS_AI_BRIDGE: aiBridge,
      [TEST_RUN_ENV]: runId,
    },
  });
  try {
    const deadline = Date.now() + 40_000;
    let up = false;
    while (!up && Date.now() < deadline) {
      up = await fetch(`http://127.0.0.1:${port}/`).then(() => true, () => false);
      if (!up) await new Promise((r) => setTimeout(r, 300));
    }
    expect(up).toBe(true);
    // The boot sweeps reach the broker right after listen: give them time.
    let found = aiBridgesOfRun(runId);
    for (let i = 0; i < 20 && found.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 250));
      found = aiBridgesOfRun(runId);
    }
    return found.length;
  } finally {
    proc.kill("SIGTERM");
    await new Promise((r) => setTimeout(r, 500));
    for (const d of aiBridgesOfRun(runId)) { try { process.kill(d.pid, "SIGKILL"); } catch { /* gone */ } }
    rmSync(dataDir, { recursive: true, force: true });
  }
}

describe("start-test-server with TOPICS_AI_BRIDGE=0", () => {
  test.skipIf(process.platform === "win32")("starts no ai-bridge daemon, while the default does", async () => {
    expect(await bootAndCount(13962, "1")).toBeGreaterThan(0);
    expect(await bootAndCount(13963, "0")).toBe(0);
  }, 110_000);
});
