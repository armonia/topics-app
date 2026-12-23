/**
 * The app package carries the Rust turn host, and the app's server can find it.
 *
 * @covers CCLI-04
 */
import { describe, test, expect } from "bun:test";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { turnHostBinary } from "../../server/providers/native/turn-host-binary";

const root = resolve(import.meta.dir, "../..");
const read = (p: string) => readFileSync(join(root, p), "utf8");
const externalBin = (p: string): string[] => JSON.parse(read(p)).bundle.externalBin;

describe("turn host in the app package", () => {
  test("the bundle names it, and no system's own config drops it", () => {
    expect(externalBin("desktop-tauri/src-tauri/tauri.conf.json")).toContain("binaries/turn-host");
    for (const f of readdirSync(join(root, "desktop-tauri/src-tauri")).filter((n) => /^tauri\..+\.conf\.json$/.test(n))) {
      const own = JSON.parse(read(`desktop-tauri/src-tauri/${f}`)).bundle?.externalBin as string[] | undefined;
      if (own) expect(own).toContain("binaries/turn-host");
    }
  });

  test("the release builds it once per system, before bundling", () => {
    const workflow = read(".github/workflows/tauri-release.yml");
    const packaged = workflow.indexOf("uses: tauri-apps/tauri-action");
    for (const os of ["macos", "windows", "linux"]) {
      const step = `run: ./scripts/build-turn-host-sidecar.sh ${os}`;
      expect(workflow.split(step)).toHaveLength(2);
      expect(workflow.indexOf(step)).toBeLessThan(packaged);
    }
  });

  test("the shell hands the server the path, and names no other engine", () => {
    const shell = read("desktop-tauri/src-tauri/src/sidecar_boot.rs");
    expect(shell).toContain('c.env("TOPICS_NATIVE_HOST_BIN"');
    expect(shell).not.toContain('"TOPICS_NATIVE_HOST"');
  });

  test("the server finds the binary at that path, and beside its own executable without it", () => {
    const mac = "/Applications/Topics.app/Contents/MacOS";
    const lookup = { platform: "darwin" as const, execPath: `${mac}/topics-server`, exists: (p: string) => p === `${mac}/turn-host` };
    expect(turnHostBinary({ TOPICS_NATIVE_HOST_BIN: `${mac}/turn-host` }, lookup)).toBe(`${mac}/turn-host`);
    expect(turnHostBinary({}, lookup)).toBe(`${mac}/turn-host`);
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
