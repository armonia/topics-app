/**
 * A file open in a project has its row in the column, like its pages and its
 * terminals: opened, gone back to, closed, reloaded, and reached with its
 * project closed. On a desktop and on a phone, on both engines.
 *
 * `SIDEBAR_FILES_SHOTS=<dir>` also writes the pictures of the delivery.
 *
 * @covers SIDEBAR-FILE-01
 */
import { expect, test, type Locator, type Page } from "@playwright/test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { goToApp } from "./helpers";
import { createTopic, deleteTopic, resetPaneStore, seedProjectInnerPanes, seedProjectPane } from "./helpers/api-fixtures";
import { canonicalTmpDir, removeTmpDir } from "./helpers/file-project";
import { waitForLayoutSettled } from "./helpers/layout";
import { openPhoneColumn } from "./helpers/phone-column";
import { E2E_BASE } from "./helpers/test-server";
import { calls, openWindow } from "./helpers/two-windows";
import { hermetic } from "./fixtures/hermetic";

hermetic(test);
// The tabs of the project in sight beside the column, and a closed tab that keeps its row.
const STORAGE = { cookies: [], origins: [{ origin: E2E_BASE, localStorage: [{ name: "app-settings", value: JSON.stringify({ tabsPosition: "both", closeArchives: false }) }] }] };
test.use({ serviceWorkers: "block", locale: "it-IT", storageState: STORAGE });
test.describe.configure({ timeout: 90_000 });

const SHOTS = process.env.SIDEBAR_FILES_SHOTS;
const NAME = "sito-armonia";
const ROOT = canonicalTmpDir("e2e-sidebar-files");
const PROJECT = join(ROOT, NAME);
const HOME = join(PROJECT, "home.md.txt");
const PRICES = join(PROJECT, "prezzi.ts");
const HOME_TAB = "file:7f3c1f8e-1111-4222-8333-444455556666";
const LOG_TAB = "process-log:e2e-gone";
const CHAT = "Rifinire la landing";
const seeded = [
  { id: HOME_TAB, type: "file", title: "home.md.txt", filePath: HOME },
  { id: LOG_TAB, type: "process-log", title: "dev:client", processId: "e2e-gone" },
] as unknown as Parameters<typeof seedProjectInnerPanes>[2];
let chatId = "";

test.beforeEach(async ({ request }) => {
  mkdirSync(PROJECT, { recursive: true });
  writeFileSync(HOME, "Testo della home\n");
  writeFileSync(PRICES, "export const prezzo = 49;\n");
  chatId = (await createTopic(request, CHAT, { projectPath: PROJECT })).id;
  await resetPaneStore(request, []);
  await seedProjectInnerPanes(request, PROJECT, seeded, [chatId]);
  await seedProjectPane(request, PROJECT);
});
test.afterEach(async ({ request }) => { await deleteTopic(request, chatId); });
test.afterAll(() => removeTmpDir(ROOT));

const column = (page: Page) => page.locator('[aria-label="Topics sidebar"]');
const fileRow = (page: Page, name: string): Locator => column(page).getByTestId("sidebar-project-file").filter({ hasText: name });
const openFile = (page: Page, path: string) => page.evaluate((p) => window.dispatchEvent(new CustomEvent("open-file", { detail: { path: p } })), path);
const inFront = (page: Page, text: string) => expect(page.getByTestId("file-pane").filter({ visible: true })).toContainText(text, { timeout: 15_000 });

/** The column in sight: on a phone it lies over the work and has to be opened. */
async function showColumn(page: Page, phone: boolean): Promise<void> {
  if (phone) await openPhoneColumn(page);
}

/** The project open, its rows in sight. */
async function openProject(page: Page, phone: boolean): Promise<void> {
  await goToApp(page);
  if (phone && !await column(page).getByTestId(`project-toggle-${NAME}`).isVisible()) await openPhoneColumn(page);
  const toggle = column(page).getByTestId(`project-toggle-${NAME}`);
  // On a phone the first press unfolds and the second goes in.
  await toggle.click();
  if (phone && await page.getByTestId("project-window").filter({ visible: true }).count() === 0) await toggle.click();
  await expect(page.getByTestId("project-window")).toBeVisible({ timeout: 15_000 });
}

/** The row's own close: the circle under a pointer, the menu under a finger. */
async function closeRow(page: Page, row: Locator, phone: boolean): Promise<void> {
  if (!phone) {
    await row.hover();
    await row.getByTestId("row-close-tab").click();
    return;
  }
  await row.dispatchEvent("contextmenu", { clientX: 120, clientY: 300, bubbles: true });
  await page.getByRole("menuitem", { name: "Chiudi", exact: true }).click();
}

for (const width of [1440, 390] as const) {
  const phone = width === 390;
  test.describe(`at ${width}`, () => {
    test.use(phone
      ? { viewport: { width, height: 844 }, hasTouch: true, isMobile: true }
      : { viewport: { width, height: 900 } });

    test("opened it has a row, a click goes back to it, the close takes it away, a reload keeps the others", async ({ page }) => {
      await openProject(page, phone);
      await openFile(page, PRICES);
      await inFront(page, "prezzo = 49");
      await showColumn(page, phone);
      const prices = fileRow(page, "prezzi.ts");
      const home = fileRow(page, "home.md.txt");
      await expect(prices).toHaveCount(1);
      await expect(prices).toHaveAttribute("aria-selected", "true");
      await expect(home).toHaveAttribute("aria-selected", "false");
      await expect(fileRow(page, "dev:client")).toHaveCount(1);
      // Under its project, in the place of a row of it.
      await expect(column(page).locator("[data-project-island]").getByTestId("sidebar-project-file")).toHaveCount(3);

      // From another tab, back to a file.
      await column(page).getByRole("treeitem").filter({ hasText: CHAT }).first().click();
      await expect(page.getByTestId("file-pane").filter({ visible: true })).toHaveCount(0);
      await showColumn(page, phone);
      await expect(prices).toHaveAttribute("aria-selected", "false");
      await home.click();
      await inFront(page, "Testo della home");
      // The same file asked for again is the same tab, and the same row.
      await openFile(page, HOME);
      await showColumn(page, phone);
      await expect(home).toHaveCount(1);
      await expect(home).toHaveAttribute("aria-selected", "true");

      // The process log answers like a file.
      await fileRow(page, "dev:client").click();
      await showColumn(page, phone);
      await expect(fileRow(page, "dev:client")).toHaveAttribute("aria-selected", "true");

      await closeRow(page, home, phone);
      await expect(home).toHaveCount(0, { timeout: 10_000 });
      await expect(page.locator(`[data-testid="project-window"] [data-pane-id="${HOME_TAB}"]`)).toHaveCount(0);

      // One file closed takes only itself away.
      await page.waitForLoadState("networkidle").catch(() => {});
      await page.reload();
      if (phone && !await prices.isVisible()) await openPhoneColumn(page).catch(() => {});
      await expect(prices).toHaveCount(1, { timeout: 15_000 });
      await expect(fileRow(page, "dev:client")).toHaveCount(1);
      await expect(home).toHaveCount(0);
      await prices.click();
      await inFront(page, "prezzo = 49");
    });

    test("with the project closed its row opens it on that file, or closes the file", async ({ page }) => {
      await openProject(page, phone);
      await openFile(page, PRICES);
      await inFront(page, "prezzo = 49");
      await showColumn(page, phone);
      const head = column(page).locator(".row-card").filter({ has: page.getByTestId(`project-toggle-${NAME}`) });
      await head.dispatchEvent("contextmenu", { clientX: 120, clientY: 300, bubbles: true });
      await page.getByRole("menuitem", { name: /^Chiudi( tab| scheda)?$/ }).click();
      await expect(page.getByTestId("project-window")).toHaveCount(0, { timeout: 10_000 });

      if (phone) await showColumn(page, phone).catch(() => {});
      const prices = fileRow(page, "prezzi.ts");
      await expect(prices).toHaveCount(1);
      await closeRow(page, prices, phone);
      await expect(prices).toHaveCount(0, { timeout: 10_000 });
      const home = fileRow(page, "home.md.txt");
      await expect(home).toHaveAttribute("aria-selected", "false");
      await home.click();
      await inFront(page, "Testo della home");
      await expect(page.locator('[data-testid="project-window"] [data-pane-id^="file:"]').filter({ hasText: "prezzi.ts" })).toHaveCount(0);
    });
  });
}

test("text typed and not saved is there when a file closed from the column is opened again", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await openProject(page, false);
  await fileRow(page, "home.md.txt").click();
  const editor = page.getByTestId("file-pane").locator(".cm-content");
  await editor.click();
  await page.keyboard.press("ControlOrMeta+End");
  await page.keyboard.type("non salvata");
  await closeRow(page, fileRow(page, "home.md.txt"), false);
  await expect(fileRow(page, "home.md.txt")).toHaveCount(0, { timeout: 10_000 });
  await openFile(page, HOME);
  await expect(editor).toContainText("non salvata", { timeout: 15_000 });
  await expect(page.getByTestId("unsaved-notice")).toBeVisible();
});

test("a project in another window: the click asks that window for the file, the circle closes it there", async ({ context }) => {
  const main = await openWindow(context, "main");
  await main.setViewportSize({ width: 1440, height: 900 });
  await goToApp(main);
  await column(main).getByTestId(`project-toggle-${NAME}`).click();
  await expect(fileRow(main, "home.md.txt")).toHaveCount(1, { timeout: 15_000 });
  await main.evaluate((id) => window.dispatchEvent(new CustomEvent("topics:tear-off", { detail: { paneIds: [id] }, cancelable: true })), `project:${encodeURIComponent(PROJECT)}`);
  await expect.poll(async () => (await calls(main, "window_detach_space")).length).toBeGreaterThan(0);
  const spaceId = String((await calls(main, "window_detach_space")).at(-1)!.space);
  const torn = await openWindow(context, "space-1");
  await torn.setViewportSize({ width: 1440, height: 900 });
  await torn.goto(`/?space=${encodeURIComponent(spaceId)}`);
  await expect(torn.getByTestId("project-window")).toBeVisible({ timeout: 15_000 });
  // The other window has said it has the project.
  await expect(column(main).locator("[data-elsewhere]")).toHaveCount(1, { timeout: 15_000 });
  await fileRow(main, "home.md.txt").click();
  await expect.poll(async () => (await calls(main, "window_show_pane")).at(-1)).toMatchObject({ label: "space-1", data: { inProject: PROJECT, showPane: HOME_TAB } });
  // The other window, handed what the shell carries.
  const asked = (await calls(main, "window_show_pane")).at(-1)!;
  await torn.evaluate((a) => window.dispatchEvent(new CustomEvent("topics:show-pane", { detail: { paneId: a.pane, adopt: a.adopt, pane: a.data } })), asked);
  await inFront(torn, "Testo della home");
  await closeRow(main, fileRow(main, "home.md.txt"), false);
  await expect(torn.locator(`[data-testid="project-window"] [data-pane-id="${HOME_TAB}"]`)).toHaveCount(0, { timeout: 10_000 });
  await expect(fileRow(main, "home.md.txt")).toHaveCount(0);
  await expect(fileRow(main, "dev:client")).toHaveCount(1);
});

// The pictures of the delivery, only when somebody asks for them.
for (const width of SHOTS ? [1440, 390] as const : []) {
  for (const scheme of ["light", "dark"] as const) {
    test(`pictures at ${width}, ${scheme}`, async ({ browser }) => {
      mkdirSync(SHOTS!, { recursive: true });
      const phone = width === 390;
      const context = await browser.newContext({
        baseURL: E2E_BASE, storageState: { cookies: [], origins: [{ origin: E2E_BASE, localStorage: [{ name: "app-settings", value: JSON.stringify({ theme: scheme }) }, { name: "theme", value: scheme }] }] },
        colorScheme: scheme, locale: "it-IT", viewport: { width, height: phone ? 844 : 900 }, deviceScaleFactor: 2, ...(phone ? { hasTouch: true, isMobile: true } : {}),
      });
      const page = await context.newPage();
      await openProject(page, phone);
      await openFile(page, PRICES);
      await inFront(page, "prezzo = 49");
      await showColumn(page, phone);
      await expect(column(page).getByTestId(`project-toggle-${NAME}`)).toBeVisible();
      if (!process.env.SIDEBAR_FILES_BEFORE) await expect(fileRow(page, "prezzi.ts")).toBeVisible();
      if (!phone) await page.mouse.move(900, 700);
      await waitForLayoutSettled(page);
      await page.screenshot({ path: join(SHOTS!, `${process.env.SIDEBAR_FILES_BEFORE ? "prima" : "dopo"}-${width}-${scheme}.png`) });
      await context.close();
    });
  }
}
