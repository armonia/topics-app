/**
 * Integration: a bridge stopped during its start-up probe leaves no orphan
 * spawn-helper (ppid 1) behind. macOS only: that is where node-pty uses the
 * spawn-helper that gets orphaned, and where it pinned release folders.
 *
 * @covers TERM-01
 */
import { describe, expect, test } from "bun:test";
import { spawn, execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const BRIDGE = join(import.meta.dir, "../runtime/bridges/pty-bridge.mjs");

function orphanHelpers(): string[] {
  const ps = execFileSync("ps", ["-axww", "-o", "pid=,ppid=,command="], { encoding: "utf8" });
  return ps.split("\n").filter((l) => /^\s*\d+\s+1\s+.*\/spawn-helper(\s|$)/.test(l));
}

describe.skipIf(process.platform !== "darwin")("bridge SIGTERM during the start-up probe", () => {
  test("leaves no spawn-helper with ppid 1", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pty-orphan-"));
    const before = new Set(orphanHelpers());
    try {
      for (let i = 0; i < 24; i++) {
        const child = spawn("node", [BRIDGE, "--socket", join(dir, `b${i}.sock`)], { stdio: "ignore" });
        // Land the signal at a different point of the probe on each round.
        await new Promise((r) => setTimeout(r, 120 + i * 12));
        const gone = new Promise((r) => child.once("exit", r));
        child.kill("SIGTERM");
        await Promise.race([gone, new Promise((r) => setTimeout(r, 3000))]);
        child.kill("SIGKILL");
      }
      await new Promise((r) => setTimeout(r, 500));
      expect(orphanHelpers().filter((l) => !before.has(l))).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30000);
});
