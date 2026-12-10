import { describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

/**
 * @covers E2E-ISO-02
 */
// A test server left behind by a card that ended badly must end by itself:
// 52 of them held 16.7 GB for days on the node PC.
describe("start-test-server max age", () => {
  test.skipIf(process.platform === "win32")("the server ends by itself after its lifetime", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "sts-age-"));
    const proc = spawn("bash", [resolve(import.meta.dir, "../../scripts/start-test-server.sh")], {
      stdio: "ignore",
      env: {
        ...process.env,
        BUN_PORT: "13961",
        DATA_DIR: dataDir,
        // Sockets inside the scratch dir: the defaults land in the real /tmp.
        TOPICS_PTY_SOCKET: join(dataDir, "pty.sock"),
        TOPICS_AI_BRIDGE_SOCKET: join(dataDir, "ai.sock"),
        TOPICS_TEST_SERVER_MAX_AGE_SEC: "4",
        // No ai-bridge: the server spawns it DETACHED at boot, so it survives
        // the max-age SIGTERM by design and lives on for its orphan grace
        // (15s under bun test). This file's process is not its parent, so
        // stopOwnAiBridges cannot see it, and when this file ran last in a
        // shard the run's stray check flagged it (#2862, unit 3). The test is
        // about the server's lifetime, not the broker.
        TOPICS_AI_BRIDGE: "0",
      },
    });
    const exited = new Promise<boolean>((done) => proc.on("exit", () => done(true)));
    const timeout = new Promise<boolean>((done) => setTimeout(() => done(false), 40_000));
    const ended = await Promise.race([exited, timeout]);
    if (!ended) proc.kill("SIGKILL");
    rmSync(dataDir, { recursive: true, force: true });
    expect(ended).toBe(true);
  }, 50_000);
});
