import { expect } from "@playwright/test";
import { test } from "./fixtures/terminal.fixture";
import {
  resetTerminalWorkspace,
  seedTerminalTopic,
  cleanupTerminalTopic,
  gotoTerminalProject,
  openShellViaSidebar,
} from "./helpers/terminal-workspace";
import { hermetic } from "./fixtures/hermetic";
import { requestUserMenu } from "./helpers/user-menu";

hermetic(test);

/**
 * Ctrl+, MUST REACH SETTINGS WHILE YOU ARE TYPING, and must not reach it while
 * a terminal owns the keyboard.
 *
 * «Settings» is the Settings page (`settings-pane`), the one the user menu's row
 * opens. The menu itself is asked for by a command (`topics:open-user-menu`),
 * and then its first row has the focus.
 *
 * Mapping the panel on Windows (card cb88f460) left one row unexplained: the
 * Settings shortcut did nothing. The handler in `useKeyboardShortcuts` yielded
 * to ANY focused text input unless `metaKey` was held, and on Windows `metaKey`
 * is always false, so the shortcut was mute exactly where the pointer usually
 * is, the chat composer. The reason for yielding is real but narrower than the
 * guard was: inside an xterm terminal (and a CodeMirror editor) Ctrl+, is a
 * REAL key, and this handler runs in capture on `window`, so its
 * `preventDefault()` would eat it before the surface saw it. A plain textarea
 * does nothing with Ctrl+, so there was nothing to yield to.
 *
 * WHY AN E2E AND NOT A UNIT TEST. The whole behaviour is `document.activeElement`
 * plus event capture: the predicate needs a real DOM (jsdom/happy-dom are
 * deliberately not dependencies here, see `client/src/test/reactHarness.ts`) and
 * the terminal case needs a real xterm with real focus. A browser is the only
 * place where this can be measured instead of imitated.
 *
 * The two cases also cover the Windows path on a Mac runner: Ctrl+, on macOS
 * Chromium is byte-for-byte the event Windows sends (`ctrlKey` true, `metaKey`
 * false), so the regression is reproducible here.
 *
 * @covers CMD-COMMA-01 @covers CMD-COMMA-02
 */
test.describe.configure({ timeout: 75_000 });

test.describe("Settings shortcut, comma", () => {
  let topicId = "";
  let topicName = "";

  test.beforeAll(async ({ request }) => {
    const seeded = await seedTerminalTopic(request, "settings-comma");
    topicId = seeded.topicId;
    topicName = seeded.topicName;
  });

  test.afterAll(async ({ request }) => {
    await cleanupTerminalTopic(request, topicId);
  });

  test("CMD-COMMA-01: Ctrl+, opens the Settings page from the chat composer", async ({ page, request }) => {
    await resetTerminalWorkspace(request, topicId);
    // The permalink, not the sidebar: this spec proves a shortcut, and reaching
    // the chat through the sidebar tree is the flaky step on a crowded test
    // server (the helper says so itself). It failed all three attempts on main
    // on 23/09, in the setup, before a key was ever pressed.
    await page.goto(`/topic/${topicId}`);

    const composer = page.getByRole("textbox", { name: /Campo del messaggio/ }).first();
    await composer.waitFor({ state: "visible", timeout: 15_000 });
    await composer.click();
    await expect(composer).toBeFocused();

    // The permalink brings its chat back in front once more when the panes land; the shortcut only
    // opens the page, so pressing it again is the same request.
    await expect(async () => {
      await page.keyboard.press("Control+,");
      await expect(page.getByTestId("settings-pane")).toBeVisible({ timeout: 2_000 });
    }).toPass({ timeout: 15_000 });
    await expect(page.getByTestId("profile-menu")).toHaveCount(0);
    await expect(page.getByTestId("settings-panel")).toHaveCount(0);
    // The menu asked for by a command: the focus is on its first row, so Enter
    // acts and the arrows continue from there.
    // Asked again while open it gives the focus again: the permalink's late return to its chat can
    // take it in between.
    await expect(async () => {
      await requestUserMenu(page);
      await expect(page.getByTestId("account-identity")).toBeFocused({ timeout: 2_000 });
    }).toPass({ timeout: 15_000 });
  });

  test("CMD-COMMA-02: in the terminal Ctrl+, is the terminal's key, Meta+, still opens the Settings page", async ({
    page,
    request,
    terminalPage,
  }) => {
    await resetTerminalWorkspace(request, topicId);
    await gotoTerminalProject(page, topicName);
    await openShellViaSidebar(page, terminalPage);
    await terminalPage.focus();

    const settings = page.getByTestId("settings-pane");
    await page.keyboard.press("Control+,");

    // A NEGATIVE assertion needs a happens-after, not a stopwatch. `toHaveCount(0)`
    // on its own passes instantly and proves nothing: the panel has not opened
    // YET is indistinguishable from it will not open. So a second keystroke is
    // sent through the same path and WAITED FOR: once the terminal has echoed
    // the marker, the Ctrl+, that went before it has certainly been processed,
    // and only then does the absence of the panel mean anything.
    const marker = `comma-${Date.now()}`;
    await terminalPage.typeCommand(`echo ${marker}`);
    await terminalPage.waitForOutput(marker);
    await expect(settings).toHaveCount(0);

    // The macOS convention is untouched: Cmd+, is absolute, terminal or not.
    await page.keyboard.press("Meta+,");
    await expect(settings).toBeVisible({ timeout: 10_000 });
  });
});
