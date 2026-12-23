/**
 * The macOS package carries the Rust turn host, and the app's server can find it.
 *
 * @covers CCLI-04
 */
import { describe, test, expect } from "bun:test";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { hostChoice } from "../../server/providers/native/detached-turn";

const root = resolve(import.meta.dir, "../..");
const read = (p: string) => readFileSync(join(root, p), "utf8");
const externalBin = (p: string): string[] => JSON.parse(read(p)).bundle.externalBin;

describe("turn host in the macOS package", () => {
  test("the macOS config adds it and drops none of the base sidecars", () => {
    expect(externalBin("desktop-tauri/src-tauri/tauri.macos.conf.json")).toEqual([
      ...externalBin("desktop-tauri/src-tauri/tauri.conf.json"),
      "binaries/turn-host",
    ]);
  });

  test("the release builds it before bundling", () => {
    const workflow = read(".github/workflows/tauri-release.yml");
    const at = workflow.indexOf("run: ./scripts/build-turn-host-sidecar.sh macos");
    expect(at).toBeGreaterThan(-1);
    expect(at).toBeLessThan(workflow.indexOf("uses: tauri-apps/tauri-action"));
  });

  test("the shell hands the server the path and keeps turns on Bun", () => {
    const shell = read("desktop-tauri/src-tauri/src/sidecar_boot.rs");
    expect(shell).toContain('c.env("TOPICS_NATIVE_HOST_BIN"');
    expect(shell).toContain('c.env("TOPICS_NATIVE_HOST", "bun")');
  });

  test("the server finds the binary at that path, and picks Bun while the shell says so", () => {
    const spec = { tools: [], mcpTools: [] };
    const path = "/Applications/Topics.app/Contents/MacOS/turn-host";
    const env = { TOPICS_NATIVE_HOST_BIN: path };
    expect(hostChoice(spec, env, (p) => p === path).cliPath).toBe(path);
    expect(hostChoice(spec, { ...env, TOPICS_NATIVE_HOST: "bun" }, () => true).poolKey).toBe("native-turn");
  });

  test.skipIf(process.platform === "win32")("the build script fails when cargo leaves no binary", () => {
    const dir = mkdtempSync(join(tmpdir(), "turn-host-sidecar-"));
    try {
      for (const d of ["scripts", "native/turn-host", "bin"]) mkdirSync(join(dir, d), { recursive: true });
      copyFileSync(join(root, "scripts/build-turn-host-sidecar.sh"), join(dir, "scripts/build.sh"));
      writeFileSync(join(dir, "bin/cargo"), "#!/bin/sh\nexit 0\n");
      chmodSync(join(dir, "bin/cargo"), 0o755);
      const run = Bun.spawnSync(["bash", join(dir, "scripts/build.sh"), "macos"], {
        env: { PATH: `${join(dir, "bin")}:/usr/bin:/bin` },
      });
      expect(run.exitCode).not.toBe(0);
      expect(run.stderr.toString()).toContain("no executable");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
