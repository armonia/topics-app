/**
 * @covers RUSTSRV-13
 *
 * The desktop app carries the Rust server and no other, and the files that build,
 * install and check it must agree.
 */
import { describe, it, expect } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "../..");
const read = (p: string) => readFileSync(resolve(ROOT, p), "utf8");

const BINS: string[] = JSON.parse(read("desktop-tauri/src-tauri/tauri.conf.json")).bundle.externalBin;
const HOOKS = read("desktop-tauri/src-tauri/installer-hooks.nsh");

describe("server of the desktop app", () => {
  it("is the Rust one, with its chat daemon, and no Bun server", () => {
    expect(BINS).toContain("binaries/topics-server-rust");
    expect(BINS).toContain("binaries/topics-ai-bridge");
    expect(BINS).not.toContain("binaries/topics-server");
    for (const gone of ["server-program", "tauri.rust-server.conf.json", "src/server_fallback.rs"]) {
      expect(existsSync(resolve(ROOT, "desktop-tauri/src-tauri", gone))).toBe(false);
    }
  });

  it("closes and deletes the server of an earlier version, on install and on uninstall", () => {
    expect(HOOKS).toContain('!define TOPICS_RETIRED_SIDECAR "topics-server.exe"');
    expect(HOOKS.split('TopicsCloseSidecar "${TOPICS_RETIRED_SIDECAR}"')).toHaveLength(3);
    expect(HOOKS.split('Delete "$INSTDIR\\${TOPICS_RETIRED_SIDECAR}"')).toHaveLength(3);
    // Not shipped, so never required of an install.
    expect(HOOKS).not.toContain('TopicsVerifySidecar "${TOPICS_RETIRED_SIDECAR}"');
  });

  // The release smokes the copy inside the signed bundle: building another one
  // would pass while the shipped file is broken.
  it.skipIf(process.platform === "win32")("smokes the program it is handed and builds none", () => {
    const dir = mkdtempSync(join(tmpdir(), "rust-smoke-"));
    const fake = (name: string, body: string) => {
      const path = join(dir, name);
      writeFileSync(path, `#!/usr/bin/env bash\n${body}\n`);
      chmodSync(path, 0o755);
      return path;
    };
    fake("cargo", "exit 9");
    fake("curl", `case "$*" in *-w*) printf 200 ;; */api/version*) echo '{"version":"0.0.0-smoke"}' ;; esac`);
    const binary = fake("handed", `echo ran >> "${join(dir, "ran")}"; exec sleep 30`);
    try {
      const run = Bun.spawnSync(["bash", resolve(ROOT, "scripts/build-server-sidecar.sh"), "smoke"], {
        env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, TMPDIR: dir, SMOKE_BIN: binary },
      });
      expect(run.stdout.toString()).toContain("[smoke] OK");
      expect(run.exitCode).toBe(0);
      expect(existsSync(join(dir, "ran"))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("gives the Rust server a round of its own on the three systems", () => {
    const smoke = read(".github/workflows/sidecar-smoke.yml");
    const job = smoke.slice(smoke.indexOf("  smoke-rust:"));
    expect(job).toContain("build-server-sidecar.sh smoke");
    for (const os of ["ubuntu-latest", "macos-latest", "windows-latest"]) expect(job).toContain(os);
  });

  it("says the same words and the same number in the shell and in the Rust server", () => {
    const shell = read("desktop-tauri/src-tauri/src/server_supervisor.rs");
    const boot = read("server-rs/src/boot.rs");
    for (const name of ["LOCK_HELD", "RESTART_ASKED"]) {
      const code = new RegExp(`const ${name}: i32 = (\\d+);`);
      expect(shell.match(code)?.[1]).toBeDefined();
      expect(shell.match(code)?.[1]).toBe(boot.match(code)?.[1] as string);
    }
    // The supervisor of a server that runs outside the app reads it too, or it would take a restart for a failure.
    expect(read("scripts/server-sentinel.ts").match(/const RESTART_ASKED = (\d+);/)?.[1]).toBe(boot.match(/const RESTART_ASKED: i32 = (\d+);/)?.[1] as string);
    const line = shell.match(/DATABASE_READY: &str = "([^"]+)";/)?.[1] as string;
    expect(boot).toContain(`println!("${line}");`);
  });
});
