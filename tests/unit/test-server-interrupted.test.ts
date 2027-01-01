import { describe, expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

/**
 * @covers E2E-ISO-02, E2E-ISO-03
 */
// A trial cut halfway cleans nothing up: the server has to leave by itself, and
// while it lives it must not be reachable from the network.
const SCRIPT = resolve(import.meta.dir, "../../scripts/start-test-server.sh");

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function until(probe: () => boolean, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (!probe()) {
    if (Date.now() > deadline) return false;
    await Bun.sleep(100);
  }
  return true;
}

/** `address:port` of every listening socket `pid` holds. */
function listening(pid: number): string[] {
  const out = spawnSync("lsof", ["-nP", "-a", "-p", String(pid), "-iTCP", "-sTCP:LISTEN", "-Fn"], { encoding: "utf8" }).stdout ?? "";
  return out.split("\n").filter((line) => line.startsWith("n")).map((line) => line.slice(1));
}

describe("a test server whose run is interrupted", () => {
  test.skipIf(process.platform === "win32" || !Bun.which("lsof"))(
    "listens on 127.0.0.1 only and ends when its starter is killed",
    async () => {
      const dataDir = mkdtempSync(join(tmpdir(), "sts-cut-"));
      const port = 13962;
      // The starter stands for a run: it launches the server, tells its PID and waits.
      const starter = spawn("bash", ["-c", 'bash "$1" >/dev/null 2>&1 & echo $!; wait', "starter", SCRIPT], {
        stdio: ["ignore", "pipe", "ignore"],
        env: {
          ...process.env,
          BUN_PORT: String(port),
          DATA_DIR: dataDir,
          // What a preview inherits from the live server: it must not win.
          SERVER_HOST: "0.0.0.0",
          TOPICS_TEST_SERVER_HOST: "",
          TOPICS_TEST_SERVER_OWNER_PID: undefined,
          TOPICS_PTY_SOCKET: join(dataDir, "pty.sock"),
          TOPICS_AI_BRIDGE_SOCKET: join(dataDir, "ai.sock"),
          TOPICS_AI_BRIDGE: "0",
        },
      });
      let printed = "";
      starter.stdout.on("data", (chunk) => { printed += chunk; });
      let server = 0;
      try {
        expect(await until(() => printed.includes("\n"), 10_000)).toBe(true);
        server = Number(printed.trim());
        // The build of the server program, when there is none yet, is inside this wait.
        expect(await until(() => listening(server).length > 0, 600_000)).toBe(true);
        expect(listening(server)).toContain(`127.0.0.1:${port}`);
        expect(listening(server).filter((address) => !address.startsWith("127.0.0.1:"))).toEqual([]);

        starter.kill("SIGKILL");
        expect(await until(() => !alive(server), 30_000)).toBe(true);
      } finally {
        starter.kill("SIGKILL");
        if (server && alive(server)) process.kill(server, "SIGKILL");
        rmSync(dataDir, { recursive: true, force: true });
      }
    },
    700_000,
  );
});
