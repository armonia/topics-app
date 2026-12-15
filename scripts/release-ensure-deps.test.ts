/**
 * A release whose node_modules got emptied must be reinstalled before the server boots,
 * instead of crash-looping on "Cannot find module" (card aeb2c71f).
 * @covers RELDEPS-01
 *
 * Runs the real script against a fake release with a local file: dependency (offline).
 */
import { describe, it, expect } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync, readFileSync } from "fs";
import { tmpdir } from "os";
import { join, resolve } from "path";

const SCRIPT = resolve(import.meta.dir, "release-ensure-deps.sh");
const START_PROD = resolve(import.meta.dir, "start-prod.sh");

function fakeRelease() {
  const dir = mkdtempSync(join(tmpdir(), "rel-deps-"));
  mkdirSync(join(dir, "dep"));
  writeFileSync(join(dir, "dep", "package.json"), JSON.stringify({ name: "localdep", version: "1.0.0" }));
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "rel", dependencies: { localdep: "file:./dep" } }));
  const env = { ...process.env, BUN_INSTALL_CACHE_DIR: join(dir, ".cache") };
  Bun.spawnSync([process.execPath, "install"], { cwd: dir, env });
  return { dir, env };
}

describe("release-ensure-deps", () => {
  it("reinstalls an emptied node_modules and leaves a healthy one alone", () => {
    const { dir, env } = fakeRelease();
    const marker = join(dir, "node_modules", "localdep", "package.json");
    expect(existsSync(marker)).toBe(true);
    const ok = Bun.spawnSync(["/bin/bash", SCRIPT, dir, process.execPath], { env });
    expect(ok.exitCode).toBe(0);
    expect(ok.stdout.toString()).not.toContain("incomplete");
    rmSync(join(dir, "node_modules"), { recursive: true });
    mkdirSync(join(dir, "node_modules"));
    const fixed = Bun.spawnSync(["/bin/bash", SCRIPT, dir, process.execPath], { env });
    expect(fixed.stdout.toString()).toContain("incomplete");
    expect(fixed.exitCode).toBe(0);
    expect(existsSync(marker)).toBe(true);
    rmSync(dir, { recursive: true, force: true });
  });

  it("start-prod.sh calls it in release mode", () => {
    expect(readFileSync(START_PROD, "utf8")).toContain("release-ensure-deps.sh");
  });
});
