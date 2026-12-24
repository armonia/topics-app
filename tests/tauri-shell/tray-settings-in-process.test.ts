/**
 * The reads themselves are proven in Rust, against CoreFoundation, which only a Mac can do. This
 * guards that proof: the pull request job still runs it, and the tray still goes through it.
 * @covers TRAY-MENU-02
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "..", "..");
const read = (path: string) => readFileSync(join(root, path), "utf8");

describe("TRAY-MENU-02: the tray reads the Mac without starting programs", () => {
  test("the macOS job runs the tests that prove the reads", () => {
    const workflow = read(".github/workflows/tauri-macos-check.yml");
    expect(workflow).toContain("runs-on: macos-");
    expect(workflow).toContain("cargo test --lib mac_settings");
    expect(workflow).toContain("cargo test --lib tray_menu ");
  });

  test("the appearance and the zone of the tray come from the in-process reads", () => {
    expect(read("desktop-tauri/src-tauri/src/tray_quota.rs")).toContain("crate::mac_settings::system_is_light()");
    expect(read("desktop-tauri/src-tauri/src/tray_menu_clock.rs")).toContain("crate::mac_settings::utc_offset_secs()");
  });
});
