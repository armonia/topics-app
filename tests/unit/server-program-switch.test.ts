/**
 * @covers RUSTSRV-13
 *
 * The switch that decides which server the desktop app carries, and the files
 * that must agree with it. It is off: flipping it is a change of its own.
 */
import { describe, it, expect } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "../..");
const read = (p: string) => readFileSync(resolve(ROOT, p), "utf8");
const bins = (p: string): string[] => JSON.parse(read(p)).bundle.externalBin;

const HOOKS = read("desktop-tauri/src-tauri/installer-hooks.nsh");
const SCRIPT = read("scripts/build-server-sidecar.sh");
const BUILD_RS = read("desktop-tauri/src-tauri/build.rs");
const RELEASE = read(".github/workflows/tauri-release.yml");

describe("server program of the desktop app", () => {
  it("is Bun as the repository stands", () => {
    expect(read("desktop-tauri/src-tauri/server-program").trim()).toBe("bun");
  });

  it("is read from the same place by the program build, the shell build and the release", () => {
    expect(SCRIPT).toContain("desktop-tauri/src-tauri/server-program");
    expect(BUILD_RS).toContain('read_to_string("server-program")');
    expect(RELEASE).toContain("desktop-tauri/src-tauri/server-program");
    expect(RELEASE).toContain("--config src-tauri/tauri.rust-server.conf.json");
  });

  it("ships the chat daemon only with the Rust server", () => {
    const base = bins("desktop-tauri/src-tauri/tauri.conf.json");
    expect(base).not.toContain("binaries/topics-ai-bridge");
    expect(bins("desktop-tauri/src-tauri/tauri.rust-server.conf.json")).toEqual([...base, "binaries/topics-ai-bridge"]);
  });

  it("closes the chat daemon before an install and requires it of no build", () => {
    expect(HOOKS).toContain('!define TOPICS_OPTIONAL_SIDECAR_1 "topics-ai-bridge.exe"');
    expect(HOOKS.match(/TopicsCloseSidecar "\$\{TOPICS_OPTIONAL_SIDECAR_1\}"/g)).toHaveLength(2);
    expect(HOOKS).toMatch(/\$\{If\} \$\{FileExists\} "\$INSTDIR\\\$\{TOPICS_OPTIONAL_SIDECAR_1\}"\s+!insertmacro TopicsVerifySidecar/);
  });
});
