/**
 * A FINISHED DOWNLOAD THAT COULD NOT GO TO DOWNLOADS SAYS WHERE IT WENT.
 *
 * When macOS denies the app the Downloads folder, the native shell still saves
 * the file, under the app's own data folder, and marks the event with the note
 * `downloads-folder-denied`. The entry in the Downloads list then reads "No
 * access to the Downloads folder: saved in <path>" instead of a bare path the
 * person would look for in Downloads and not find.
 *
 * Playwright runs the web build in Chromium: the pane takes its native branch
 * because the Tauri shell is faked (by `helpers/fake-tauri-shell.ts`, the only
 * way to fake it, which also keeps every call on the test server). The fake
 * answers the first `browser_take_download_events` of each page with one
 * finished download carrying that note, then an empty queue, as the real
 * shell drains it.
 *
 * The list is photographed at the widths a person uses (375, 768, 1440, 3440):
 * on a phone the pane has a title row and no tab strip, so the sheet is opened
 * from that title; elsewhere the tab's dots open it on the downloads list.
 *
 * @covers BROWSER-CHAT-02
 */
import { expect, test, type Locator, type Page } from "@playwright/test";
import { join } from "node:path";
import { resetPaneStore, seedPaneStore } from "./helpers/api-fixtures";
import { testServerEnv } from "./helpers/test-server";
import { hermetic } from "./fixtures/hermetic";
import { fakeTauriShell } from "./helpers/fake-tauri-shell";
import { openSheetLevel, openTabSheet, tabSheet } from "./helpers/tab-sheet";

// Uploaded by the CI as `visual-proof-shots-<shard>`: the design-system gate wants
// these four widths committed as the visual proof of the native Download menu.
const SHOTS = "test-results/visual-proof";

hermetic(test);

const CTX = "downloads-denied-probe";
const PANE_ID = `browser:${CTX}`;
const FILE_NAME = "quarterly-report.pdf";
/** Where the shell falls back to: the app's data folder of the test server. */
const SAVED_PATH = join(testServerEnv().TOPICS_HOME, "downloads", FILE_NAME);
/** `downloads.folderDenied`, in either language the test server may speak. */
const DENIED_TEXT = /No access to the Downloads folder: saved in|Nessun accesso alla cartella Download: salvato in/;

async function seedBrowserPane(request: Parameters<typeof seedPaneStore>[0]): Promise<void> {
  await seedPaneStore(request, () => ({
    panes: { [PANE_ID]: { id: PANE_ID, type: "browser", title: "Reports", url: "https://example.com/reports" } },
    groups: { "group:default": { id: "group:default", paneIds: [PANE_ID], splitRatio: 1, splitAxis: "horizontal" } },
    projects: {},
    groupOrder: ["group:default"],
    closedStack: [],
  }));
}

/** The Tauri shell, faked, with one denied download queued for this pane. */
async function fakeShellWithDeniedDownload(page: Page): Promise<void> {
  await fakeTauriShell(page, ({ ctx, filename, savedPath }) => {
    const w = window as unknown as { __calls: string[]; __downloadServed: boolean };
    w.__calls = [];
    w.__downloadServed = false;
    return (cmd: string, args?: unknown) => {
      w.__calls.push(cmd);
      if (cmd === "browser_take_download_events") {
        const id = (args as { id?: string } | undefined)?.id;
        if (id !== ctx || w.__downloadServed) return Promise.resolve([]);
        w.__downloadServed = true;
        return Promise.resolve([{
          kind: "done",
          id: "dl-denied-1",
          url: `https://example.com/reports/${filename}`,
          filename,
          success: true,
          state: "completed",
          savedPath,
          note: "downloads-folder-denied",
        }]);
      }
      if (cmd === "browser_devtools_open") return Promise.resolve(false);
      if (cmd.startsWith("browser_take_") || cmd === "browser_download_progress") return Promise.resolve([]);
      return Promise.resolve(null);
    };
  }, { ctx: CTX, filename: FILE_NAME, savedPath: SAVED_PATH });
}

const downloadServed = (page: Page) =>
  page.evaluate(() => (window as unknown as { __downloadServed: boolean }).__downloadServed);

/**
 * Load the app and wait for its chrome: the sidebar on a wide window, the
 * bottom bar on a phone, whose sidebar is a folded drawer `goToApp` would wait on.
 */
async function openApp(page: Page): Promise<void> {
  await page.goto("/");
  await expect(page.locator('[aria-label="Topics sidebar"]:visible, [data-testid="mobile-chrome-bar"]:visible, [data-testid="sidebar-reopen"]:visible').first())
    .toBeVisible({ timeout: 15_000 });
}

/**
 * Open the pane's Downloads list. A phone draws the surface's name instead of
 * the tab strip, and its sheet answers the right click on that title; on a
 * wider window the tab's dots, with a download in the list, open the sheet
 * straight on it.
 */
async function openDownloadsList(page: Page): Promise<Locator> {
  const menu = page.getByTestId("browser-downloads-menu");
  const phoneTitle = page.getByTestId("mobile-pane-title");
  if (await phoneTitle.count()) {
    await openTabSheet(page, phoneTitle.first());
  } else {
    const tab = page.locator(`[role="tab"][data-pane-id="${PANE_ID}"]`).first();
    const dots = tab.getByTestId("browser-tab-menu");
    await expect(dots, "the tab counts the download").toHaveAttribute("data-downloads", "1", { timeout: 10_000 });
    // The dots are revealed under the pointer.
    await tab.hover();
    await dots.click();
    await expect(tabSheet(page)).toBeVisible({ timeout: 5_000 });
  }
  // The list lives in the Tools level. Opened from the dots with a download in
  // it, the sheet asks the list to open itself ONE TASK after it mounts: clicking
  // its row before that lands would toggle it shut again, so give the request
  // time to land first and click only when the list is still not open.
  if (!(await phoneTitle.count())) {
    await menu.waitFor({ state: "visible", timeout: 2_000 }).catch(() => {});
  }
  if (!(await menu.isVisible())) {
    // Opened straight: walking the levels in order leaves Page open, and on a
    // phone its panel covers the Tools row.
    const tools = page.getByTestId("tab-sheet-level-tools-menu");
    const level = (await tools.isVisible()) ? tools : await openSheetLevel(page, "tools");
    const row = level.getByTestId("browser-tab-downloads");
    if ((await row.getAttribute("aria-expanded")) !== "true") await row.click();
  }
  await expect(menu).toBeVisible({ timeout: 5_000 });
  return menu;
}

test.describe("native browser pane, Downloads folder denied", () => {
  test.describe.configure({ timeout: 120_000 });

  test.afterEach(async ({ request }) => { await resetPaneStore(request, []); });

  test("the finished entry says the folder was denied and where the file was saved, at every width", async ({ page, request }, testInfo) => {
    await seedBrowserPane(request);
    await fakeShellWithDeniedDownload(page);
    // A phone opens with the topic list drawn over the whole surface, pane title
    // included: start with it folded, the state a phone pane is read in.
    await page.addInitScript(() => {
      try { localStorage.setItem("topics-mobile-drawer-collapsed", "1"); } catch { /* private mode */ }
    });
    for (const width of [375, 768, 1440, 3440]) {
      await page.setViewportSize({ width, height: 900 });
      // A page of its own per width: the fake serves the download once per
      // document, and a phone width folds the layout the next width would keep.
      await openApp(page);
      await expect.poll(() => downloadServed(page), { timeout: 30_000, message: `the pane drained its downloads at ${width}` }).toBe(true);

      const menu = await openDownloadsList(page);
      const entry = menu.getByTestId("browser-download-entry");
      await expect(entry).toHaveCount(1);
      // Finished: the check mark, not the warning of a failed download.
      await expect(entry).toHaveAttribute("data-state", "completed");
      await expect(entry.getByTestId("browser-download-item")).toHaveText(FILE_NAME);
      await expect(entry.getByText(DENIED_TEXT), `the denied folder is said at ${width}`).toBeVisible();
      await expect(entry).toContainText(SAVED_PATH);
      await testInfo.attach(`downloads-denied-${width}`, {
        body: await page.screenshot({ path: `${SHOTS}/downloads-denied-${width}.png` }),
        contentType: "image/png",
      });
    }
  });
});
