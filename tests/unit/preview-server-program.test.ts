import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

/**
 * @covers PREVIEW-SERVER-01
 */
// Without the Bun server, a card that changes the server lost its preview on every computer that
// has no compiler: the script tried to build it and ended with «cargo: command not found».
const SCRIPT = resolve(import.meta.dir, "../../scripts/start-test-server.sh");

function tool(path: string, says: string, exit: number): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `#!/bin/sh\necho "${says}"\nexit ${exit}\n`);
  chmodSync(path, 0o755);
}

function start(own: Record<string, string>): { status: number | null; out: string } {
  const home = mkdtempSync(join(realpathSync(tmpdir()), "preview-program-"));
  try {
    tool(join(home, "bin/cargo"), "COMPILES HERE", 3);
    tool(join(home, ".topics/server-rs/other-sources/topics-server-rs"), "THE PROGRAM OF OTHER SOURCES", 0);
    const run = spawnSync("bash", [SCRIPT], {
      encoding: "utf8",
      timeout: 40_000,
      env: {
        PATH: `${join(home, "bin")}:${process.env.PATH}`,
        HOME: home,
        BUN_PORT: "13963",
        DATA_DIR: join(home, "data"),
        TOPICS_PTY_SOCKET: join(home, "pty.sock"),
        TOPICS_AI_BRIDGE_SOCKET: join(home, "ai.sock"),
        TOPICS_AI_BRIDGE: "0",
        TOPICS_TEST_SERVER_MAX_AGE_SEC: "5",
        ...own,
      },
    });
    return { status: run.status, out: run.stdout + run.stderr };
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

describe.skipIf(process.platform === "win32")("the server program of a preview", () => {
  test("with no program of its own sources, a preview runs the one this computer has and says so", () => {
    const { status, out } = start({ TOPICS_PREVIEW_ANY_SERVER: "1" });
    expect(out).toContain("THE PROGRAM OF OTHER SOURCES");
    expect(out).toContain("not the one of this checkout");
    expect(out).not.toContain("COMPILES HERE");
    expect(status).toBe(0);
  });

  test("a test server never runs the program of other sources", () => {
    const { status, out } = start({});
    expect(out).toContain("COMPILES HERE");
    expect(out).not.toContain("THE PROGRAM OF OTHER SOURCES");
    expect(status).not.toBe(0);
  });
});
