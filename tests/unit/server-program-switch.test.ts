/**
 * @covers RUSTSRV-13
 *
 * The switch that decides which server the desktop app carries, and the files
 * that must agree with it. It is on: the app starts Rust, and carries Bun to go back to.
 */
import { describe, it, expect } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "../..");
const read = (p: string) => readFileSync(resolve(ROOT, p), "utf8");
const bins = (p: string): string[] => JSON.parse(read(p)).bundle.externalBin;

const HOOKS = read("desktop-tauri/src-tauri/installer-hooks.nsh");
const SCRIPT = read("scripts/build-server-sidecar.sh");
const BUILD_RS = read("desktop-tauri/src-tauri/build.rs");
const RELEASE = read(".github/workflows/tauri-release.yml");

describe("server program of the desktop app", () => {
  it("is Rust as the repository stands", () => {
    expect(read("desktop-tauri/src-tauri/server-program").trim()).toBe("rust");
  });

  it("is read from the same place by the program build, the shell build and the release", () => {
    expect(SCRIPT).toContain("desktop-tauri/src-tauri/server-program");
    expect(BUILD_RS).toContain('read_to_string("server-program")');
    expect(RELEASE).toContain("desktop-tauri/src-tauri/server-program");
    expect(RELEASE).toContain("--config src-tauri/tauri.rust-server.conf.json");
  });

  it("ships the Rust server and its chat daemon beside Bun, only when it is on", () => {
    const base = bins("desktop-tauri/src-tauri/tauri.conf.json");
    expect(base).toContain("binaries/topics-server");
    expect(base).not.toContain("binaries/topics-server-rust");
    expect(bins("desktop-tauri/src-tauri/tauri.rust-server.conf.json")).toEqual([...base, "binaries/topics-server-rust", "binaries/topics-ai-bridge"]);
  });

  it("closes both before an install and requires them of no build", () => {
    for (const [n, name] of [["1", "topics-ai-bridge.exe"], ["2", "topics-server-rust.exe"]]) {
      expect(HOOKS).toContain(`!define TOPICS_OPTIONAL_SIDECAR_${n} "${name}"`);
      expect(HOOKS.split(`TopicsCloseSidecar "\${TOPICS_OPTIONAL_SIDECAR_${n}}"`)).toHaveLength(3);
      expect(HOOKS).toMatch(new RegExp(String.raw`\$\{If\} \$\{FileExists\} "\$INSTDIR\\\$\{TOPICS_OPTIONAL_SIDECAR_${n}\}"\s+!insertmacro TopicsVerifySidecar`));
    }
  });

  // The release smokes the copy inside the signed bundle: building another one
  // would pass while the shipped file is broken.
  it.skipIf(process.platform === "win32")("smokes the Rust program it is handed and builds none", () => {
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
        env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, TMPDIR: dir, TOPICS_SERVER_PROGRAM: "rust", SMOKE_BIN: binary },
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
    expect(job).toContain("TOPICS_SERVER_PROGRAM: rust");
    for (const os of ["ubuntu-latest", "macos-latest", "windows-latest"]) expect(job).toContain(os);
  });

  it("says the same words and the same number in the shell and in the Rust server", () => {
    const shell = read("desktop-tauri/src-tauri/src/server_fallback.rs");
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
