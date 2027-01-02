/**
 * @covers NATDEL-06
 *
 * The desktop app is kept awake from a request to its release, and never by a
 * setting of the window (a chat at work asks the same way, IDLE-09): `backgroundThrottling: disabled` held for the whole life
 * of the app, agents or not (review of card 6221856c). The Rust half is compiled
 * and unit tested in CI on macOS; what only the source can say is checked here.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const shell = (file: string) => readFileSync(join(import.meta.dir, "../../desktop-tauri/src-tauri", file), "utf8");

describe("the desktop app is awake only while it hosts a page or a chat works", () => {
  test("no window opts out of the system's background scheduling for good", () => {
    const { app } = JSON.parse(shell("tauri.conf.json")) as { app: { windows: Record<string, unknown>[] } };
    expect(app.windows.length).toBeGreaterThan(0);
    for (const window of app.windows) expect(window).not.toHaveProperty("backgroundThrottling");
  });

  test("closing a view, a reload included, ends its hold before the view is looked up", () => {
    const source = shell("src/browser_panes.rs");
    const evict = source.slice(source.indexOf("pub(crate) fn browser_evict_pane("));
    const letGo = evict.indexOf("browser_background::let_go(app, id)");
    expect(letGo).toBeGreaterThan(0);
    expect(letGo).toBeLessThan(evict.indexOf("app.get_webview("));
  });
});
