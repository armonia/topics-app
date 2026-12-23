/**
 * The width itself is measured in Rust, on a real NSMenu, which only a Mac can do. This guards the
 * two ways that measure could quietly stop meaning anything: the CI job no longer running it, and a
 * tab stop written by hand again instead of taken from the width of the menu.
 * @covers TRAY-MENU-01
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "..", "..");
const read = (path: string) => readFileSync(join(root, path), "utf8");

describe("TRAY-MENU-01: the tray menu is as wide as its cards", () => {
  test("the macOS job runs the tests that measure it", () => {
    const workflow = read(".github/workflows/tauri-macos-check.yml");
    expect(workflow).toContain("runs-on: macos-");
    expect(workflow).toContain("cargo test --lib tray_menu ");
    expect(read("desktop-tauri/src-tauri/src/tray_menu_native.rs")).toContain('#[path = "tray_menu_width_tests.rs"]');
  });

  test("every tab stop comes from the width of the menu", () => {
    const source = read("desktop-tauri/src-tauri/src/tray_menu.rs");
    const body = source.slice(source.indexOf("pub fn tabs(self)"), source.indexOf("/// How a project's priority shows"));
    const tables = [...body.matchAll(/=> &\[(.+)\]/g)].map((m) => m[1]!.split(", "));
    expect(tables.length).toBe(6);
    for (const stop of tables.flat()) expect(stop).toMatch(/^TAB_MAX( - \d+\.0)?$/);
  });
});
