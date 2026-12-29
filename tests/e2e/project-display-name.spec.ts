/**
 * A registered project reads with its registered name wherever a name is
 * written, never with its folder's: the sidebar row, the window's title, the
 * phone's title, the history and the search. A project with no row keeps the
 * folder's name.
 *
 * @covers PROJECT-NAME-01
 */
import { mkdirSync } from "node:fs";
import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { goToApp } from "./helpers";
import { createTopic, deleteTopic, resetPaneStore, seedPaneStore, seedProjectInnerChats, seedProjectPane } from "./helpers/api-fixtures";
import { canonicalTmpRoot, removeTmpDir } from "./helpers/file-project";
import { E2E_BASE } from "./helpers/test-server";
import { hermetic } from "./fixtures/hermetic";

hermetic(test);
// The shipped layout: the tabs are listed in the column and a window is headed by its title.
test.use({
  viewport: { width: 1440, height: 900 },
  storageState: { cookies: [], origins: [{ origin: E2E_BASE, localStorage: [{ name: "app-settings", value: JSON.stringify({ tabsPosition: "side" }) }] }] },
});
test.describe.configure({ mode: "serial", timeout: 90_000 });

const STAMP = Date.now().toString(36);
const ROOT = `${canonicalTmpRoot()}/e2e-display-name-${STAMP}`;
const FOLDER = `zzdir-${STAMP}`;
const PATH = `${ROOT}/${FOLDER}`;
const PLAIN = `unlisted-${STAMP}`;
const PLAIN_PATH = `${ROOT}/${PLAIN}`;
const FIRST = `First Name ${STAMP}`;
const SHOWN = `Shown Name ${STAMP}`;
const AGAIN = `Third Name ${STAMP}`;
let row = "";
const chats: string[] = [];

async function rename(request: APIRequestContext, name: string): Promise<void> {
  const res = await request.patch(`${E2E_BASE}/api/projects/${row}`, { data: { name } });
  expect(res.ok(), await res.text()).toBe(true);
}

test.beforeAll(async ({ request }) => {
  mkdirSync(PATH, { recursive: true });
  mkdirSync(PLAIN_PATH, { recursive: true });
  const res = await request.post(`${E2E_BASE}/api/projects`, { data: { name: FIRST, slug: `display-name-${STAMP}`, path: PATH } });
  expect(res.ok(), await res.text()).toBe(true);
  row = ((await res.json()) as { id: string }).id;
  await rename(request, SHOWN);
  chats.push((await createTopic(request, "Chat of the listed one", { projectPath: PATH })).id);
  chats.push((await createTopic(request, "Chat of the other one", { projectPath: PLAIN_PATH })).id);
});
test.beforeEach(async ({ request }) => {
  await rename(request, SHOWN);
  await resetPaneStore(request, []);
  await seedProjectPane(request, PLAIN_PATH);
  await seedProjectInnerChats(request, PLAIN_PATH, [chats[1]!]);
  await seedProjectPane(request, PATH);
  await seedProjectInnerChats(request, PATH, [chats[0]!]);
});
test.afterAll(async ({ request }) => {
  await resetPaneStore(request, []);
  for (const id of chats) await deleteTopic(request, id).catch(() => {});
  removeTmpDir(ROOT);
});

const sidebar = (page: Page) => page.locator('[aria-label="Topics sidebar"]:visible');
const sidebarRow = (page: Page, name: string) => sidebar(page).getByTestId(`project-toggle-${name}`);

/** Brings the listed project's window to the front, from its own row. */
async function openListed(page: Page, name: string): Promise<void> {
  await expect(sidebarRow(page, name)).toBeVisible({ timeout: 20_000 });
  await sidebar(page).locator(".row-card", { has: page.getByTestId(`project-toggle-${name}`) }).locator('[data-row-name="project"]').click();
}

/** Every word and accessible name on screen; path tooltips are not names. */
const written = (page: Page) => page.evaluate(() =>
  [document.body.innerText, ...[...document.querySelectorAll("[aria-label]")].map((el) => el.getAttribute("aria-label"))].join("\n"));

test("the row, the window's title, the history and the search say the registered name", async ({ page, request }) => {
  test.info().annotations.push({ type: "spec", description: "PROJECT-NAME-01" });
  await seedPaneStore(request, async () => {
    const res = await request.get(`${E2E_BASE}/api/ui-state/pane-store-v2`);
    const { value } = (await res.json()) as { value: Record<string, unknown> };
    return {
      ...value,
      closedStack: [{
        id: "closed-of-listed", closedAt: Date.now() - 60_000, projectPath: PATH, level: "project",
        pane: { id: "board:closed-of-listed", type: "board", title: "Closed board" },
        groupId: "group:default", groupIndex: 0, focusedAtClose: false, tabOrderSnapshot: [], seq: 1,
      }],
    };
  });
  await goToApp(page);
  await openListed(page, SHOWN);
  await expect(page.getByTestId("cell-title-crumb").filter({ visible: true })).toContainText(SHOWN, { timeout: 20_000 });
  await expect(sidebarRow(page, FOLDER)).toHaveCount(0);
  expect(await written(page)).not.toContain(FOLDER);

  await page.keyboard.press("Meta+k");
  const palette = page.getByTestId("command-palette");
  const field = palette.getByTestId("browser-new-tab-input");
  await field.fill("cronologia");
  await palette.locator('[data-testid="new-tab-row"][data-kind="history-all"]').click();
  const entry = palette.getByRole("option").filter({ hasText: "Closed board" });
  await expect(entry).toContainText(SHOWN);
  await expect(entry).not.toContainText(FOLDER);
  await page.keyboard.press("Escape");
  await expect(palette).toBeHidden();

  await page.keyboard.press("Meta+Shift+p");
  await expect(palette).toHaveAttribute("data-scope", "projects");
  await field.fill(STAMP);
  await expect(palette.getByRole("option").filter({ hasText: SHOWN })).not.toHaveCount(0);
  expect(await palette.innerText()).not.toContain(FOLDER);
});

test("on a 390 px phone the title says the registered name", async ({ page }) => {
  test.info().annotations.push({ type: "spec", description: "PROJECT-NAME-01" });
  await goToApp(page);
  await openListed(page, SHOWN);
  await page.setViewportSize({ width: 390, height: 844 });
  const crumb = page.getByTestId("cell-title-crumb").filter({ visible: true });
  await expect(crumb.locator(`[aria-label*="${SHOWN}"]`)).not.toHaveCount(0, { timeout: 20_000 });
  expect(await written(page)).not.toContain(FOLDER);
});

test("after a reload the folder's name is on no frame", async ({ page }) => {
  test.info().annotations.push({ type: "spec", description: "PROJECT-NAME-01" });
  await goToApp(page);
  await openListed(page, SHOWN);
  await expect(page.getByTestId("cell-title-crumb").filter({ visible: true })).toContainText(SHOWN, { timeout: 20_000 });

  await page.addInitScript((folder) => {
    const seen: string[] = [];
    (window as unknown as { leaked: string[] }).leaked = seen;
    const look = () => {
      for (const el of document.querySelectorAll("[aria-label]")) {
        const label = el.getAttribute("aria-label")!;
        if (label.includes(folder)) seen.push(label);
      }
      const walker = document.createTreeWalker(document.documentElement, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        if (node.textContent!.includes(folder) && !node.parentElement?.closest("script")) seen.push(node.textContent!);
      }
    };
    new MutationObserver(look).observe(document, { subtree: true, childList: true, characterData: true, attributeFilter: ["aria-label"] });
  }, FOLDER);
  // The list is held back: the frames before it arrives are the ones at stake.
  let release = () => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  await page.route("**/api/all-boards/projects", async (route) => { await held; await route.continue(); });
  await page.reload();
  await expect(sidebarRow(page, SHOWN)).toBeVisible({ timeout: 20_000 });
  await expect(page.getByTestId("cell-title-crumb").filter({ visible: true })).toContainText(SHOWN, { timeout: 20_000 });
  const listed = page.waitForResponse("**/api/all-boards/projects");
  release();
  await listed;
  await expect(sidebarRow(page, SHOWN)).toBeVisible();
  expect(await page.evaluate(() => (window as unknown as { leaked: string[] }).leaked)).toEqual([]);
});

test("a rename made elsewhere reaches this window without a reload", async ({ page, request }) => {
  test.info().annotations.push({ type: "spec", description: "PROJECT-NAME-01" });
  await goToApp(page);
  await openListed(page, SHOWN);
  await page.evaluate(() => { (window as unknown as { sameDocument: boolean }).sameDocument = true; });
  await rename(request, AGAIN);
  await expect(sidebarRow(page, AGAIN)).toBeVisible({ timeout: 20_000 });
  await expect(page.getByTestId("cell-title-crumb").filter({ visible: true })).toContainText(AGAIN);
  await expect(sidebarRow(page, SHOWN)).toHaveCount(0);
  expect(await page.evaluate(() => (window as unknown as { sameDocument?: boolean }).sameDocument)).toBe(true);
});

test("a project with no row keeps its folder's name, beside one that has one", async ({ page }) => {
  test.info().annotations.push({ type: "spec", description: "PROJECT-NAME-01" });
  await goToApp(page);
  await expect(sidebarRow(page, PLAIN)).toBeVisible({ timeout: 20_000 });
  await expect(sidebarRow(page, SHOWN)).toBeVisible();
});
