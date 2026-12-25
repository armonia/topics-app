/**
 * @covers NATDEL-06
 *
 * The request to host a card tab reaches the app through the main window's page.
 * With WebKit's default scheduling that page is suspended once it is out of
 * sight (measured on a locked Mac, card 6221856c): the frame was sent, never
 * handled, and every call fell back to the headless browser.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const config = JSON.parse(
  readFileSync(join(import.meta.dir, "../../desktop-tauri/src-tauri/tauri.conf.json"), "utf8"),
) as { app: { windows: { label?: string; backgroundThrottling?: string }[] } };

describe("main window of the desktop app", () => {
  test("is not suspended while the app is in the background", () => {
    const main = config.app.windows.find((w) => (w.label ?? "main") === "main");
    expect(main?.backgroundThrottling).toBe("disabled");
  });
});
