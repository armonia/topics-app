/**
 * WHERE the localStorage WAL guard runs in the shell's launch.
 *
 * What it does to the files is proven by the shell's own Rust tests
 * (`desktop-tauri/src-tauri/src/webview_wal_tests.rs`, run by `cargo test --lib`).
 * Those cannot see the order of the builder chain, which is what keeps the guard
 * away from a database a running instance, or our own window, has open.
 *
 * @covers RUNTIME-27
 */
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const lib = readFileSync(join(import.meta.dir, "../../desktop-tauri/src-tauri/src/lib.rs"), "utf8");

test("the WAL guard is the plugin set up right after single-instance", () => {
  const plugins = [...lib.matchAll(/^\s*\.plugin\(\s*([\w:]+)/gm)].map((m) => m[1]);
  expect(plugins.slice(0, 2)).toEqual(["tauri_plugin_single_instance::init", "webview_wal_boot::plugin"]);
});
