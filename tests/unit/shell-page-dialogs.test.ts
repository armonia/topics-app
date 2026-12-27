/**
 * A PAGE'S DIALOGS ARE SEEN.
 *
 * WKWebView shows nothing for `alert`, `confirm` and `prompt` unless the shell
 * answers them, and a webview built without that still compiles and works: the
 * page just reads `false`. What the sheet does on a real window is checked on
 * macOS by `examples/pane_dialogs.rs`; this reads the wiring from the source.
 * @covers BROWSER-DIALOG-01
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { rustFnBody, readTauriShellSource } from "../helpers/tauri-shell-source";

const ROOT = join(import.meta.dir, "..", "..");
const read = (path: string) => readFileSync(join(ROOT, path), "utf8");
const shell = readTauriShellSource();

describe("a page's alert, confirm and prompt are seen", () => {
  test("the panes and the windows their pages open both get the dialogs", () => {
    expect(rustFnBody(shell, "fn browser_open_inner(")).toContain("install_page_dialogs(&wv)");
    expect(rustFnBody(shell, "fn open_page_popup(")).toContain("install_page_dialogs(");
  });

  test("all three calls are answered, on a sheet that does not stop the app", () => {
    const dialogs = read("desktop-tauri/src-tauri/src/browser_dialogs.rs").replace(/^\s*\/\/.*$/gm, "");
    for (const panel of ["AlertPanel", "ConfirmPanel", "TextInputPanel"]) {
      expect(dialogs).toContain(`webView:runJavaScript${panel}With`);
    }
    expect(dialogs).toContain("beginSheetModalForWindow");
    expect(dialogs).not.toContain("runModal");
  });

  test("the check on a real window runs on macOS", () => {
    expect(read(".github/workflows/tauri-macos-check.yml")).toContain("cargo run --example pane_dialogs");
  });
});
