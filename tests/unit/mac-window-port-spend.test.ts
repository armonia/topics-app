/**
 * The Mac gives back the WindowServer ports of an `osascript` or of a browser start only at logout.
 * The behaviour is proven by the cargo tests of the Rust server (`processes/tests.rs` of
 * server-system-around, `launch.rs` of server-browser); this file keeps the requirements claimed and
 * fails if the wiring that reaches them is gone.
 * @covers LIVETERM-05 BROWSER-REAP-02
 */
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const read = (path: string) => readFileSync(join(import.meta.dir, "..", "..", "native", path), "utf8");

test("the Terminal.app read asks ps before it starts osascript", () => {
  const source = read("server-system-around/src/processes/live_terminals.rs");
  const refresh = source.slice(source.indexOf("fn refresh_terminal_app"), source.indexOf("fn keep_tabs"));
  expect(refresh).toContain("TerminalProcs::Closed");
  expect(refresh.indexOf("TerminalProcs::Closed")).toBeLessThan(refresh.indexOf('run("osascript"'));
});

test("the engine takes its idle browser grace from the platform", () => {
  expect(read("server-browser/src/service.rs")).toContain('launch::idle_browser_grace(cfg!(target_os = "macos"))');
});
