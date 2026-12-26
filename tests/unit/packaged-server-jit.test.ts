/**
 * The server inside the signed macOS app must be able to start: it needs the JIT
 * entitlement, the release has to launch it, and a failed build must not publish.
 *
 * @covers RELEASE-03
 */
import { describe, test, expect } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const root = resolve(import.meta.dir, "../..");
const read = (p: string) => readFileSync(resolve(root, p), "utf8");
const workflow = read(".github/workflows/tauri-release.yml");

describe("the packaged server can run", () => {
  test("the macOS bundle is signed with the JIT entitlement", () => {
    const config = JSON.parse(read("desktop-tauri/src-tauri/tauri.conf.json"));
    expect(config.bundle.macOS.entitlements).toBe("Entitlements.plist");
    expect(read("desktop-tauri/src-tauri/Entitlements.plist")).toMatch(/com\.apple\.security\.cs\.allow-jit<\/key>\s*<true\/>/);
  });

  test("the release launches the server from the signed bundle, after building it", () => {
    const at = workflow.indexOf("name: The packaged server answers");
    expect(at).toBeGreaterThan(workflow.indexOf("uses: tauri-apps/tauri-action"));
    expect(workflow.slice(at, at + 600)).toContain('SMOKE_BIN="$server"');
  });

  test("a build that failed that check is never published", () => {
    const publish = workflow.slice(workflow.indexOf("name: Publish the release"));
    expect(publish.split("\n")[1]).toContain("needs.build.result == 'success'");
  });
});
