/**
 * NEWTAB-ARC-06: every door of the new tab opens ONE tab, in the window where
 * the person is, with the caret in its field.
 *
 * The scene is a day's work: a project with a project of its own and symbolic
 * links inside, a chat of it deleted while its browser was open, a chat of
 * another project torn off in a window of its own, the pages reloaded.
 *
 * @covers NEWTAB-ARC-06, WINDOW-06, WINDOW-03
 */
import { expect, test, type APIRequestContext, type BrowserContext, type Locator, type Page } from "@playwright/test";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { goToApp } from "./helpers";
import {
  closeAllBrowserContexts, createTopic, deleteTask, deleteTopic, resetPaneStore, seedProjectInnerPanes, seedProjectPane,
} from "./helpers/api-fixtures";
import { canonicalTmpDir, removeTmpDir } from "./helpers/file-project";
import { projectRow } from "./helpers/project-row";
import { E2E_BASE } from "./helpers/test-server";
import { calls, openAsked, openWindow, tabOf } from "./helpers/two-windows";
import { boardIdFor, ensureBoardProject } from "./helpers/board-project";
import { hermetic } from "./fixtures/hermetic";
import { bringTabForward } from "./helpers/tab-front";

hermetic(test);
test.use({ serviceWorkers: "block", locale: "it-IT", viewport: { width: 1440, height: 900 } });
test.describe.configure({ timeout: 90_000 });

let root = "";
let studio = "";
let clinic = "";
let rowIds: string[] = [];
let studioChat = "";
let browsingChat = "";
let clinicChat = "";

test.beforeEach(async ({ request }) => {
  root = canonicalTmpDir("e2e-newtab-doors");
  studio = join(root, "studio");
  clinic = join(root, "clinic");
  const child = join(studio, "synth");
  mkdirSync(join(studio, "scenes", "stone"), { recursive: true });
  mkdirSync(child, { recursive: true });
  mkdirSync(clinic, { recursive: true });
  writeFileSync(join(studio, "README.md"), "# Studio\n");
  rowIds = [];
  for (const path of [studio, child, clinic]) {
    const name = path.split("/").pop()!;
    const res = await request.post(`${E2E_BASE}/api/projects`, { data: { name, slug: `${name}-${Date.now()}`, path } });
    expect(res.status(), await res.text()).toBe(201);
    rowIds.push(((await res.json()) as { id: string }).id);
  }
  const merged = await request.patch(`${E2E_BASE}/api/projects/${rowIds[1]}`, { data: { parentId: rowIds[0], mergeMode: "accorpa" } });
  expect(merged.ok(), await merged.text()).toBe(true);

  studioChat = (await createTopic(request, "Stone, first draft", { projectPath: studio })).id;
  browsingChat = (await createTopic(request, "Dojo, with a page open", { projectPath: studio })).id;
  clinicChat = (await createTopic(request, "Clinic records", { projectPath: clinic })).id;
  await resetPaneStore(request, []);
  await seedProjectInnerPanes(request, studio, [
    { id: `browser:${browsingChat}`, type: "browser", title: "Dojo", url: "http://127.0.0.1:9/", titleSource: "user" },
  ], [studioChat, browsingChat]);
  await seedProjectInnerPanes(request, clinic, [], [clinicChat]);
  await seedProjectPane(request, studio);
  await seedProjectPane(request, clinic);
});
test.afterEach(async ({ request }) => {
  await closeAllBrowserContexts(request);
  for (const id of [studioChat, browsingChat, clinicChat]) await deleteTopic(request, id).catch(() => {});
  for (const id of [...rowIds].reverse()) await request.delete(`${E2E_BASE}/api/projects/${id}`).catch(() => {});
  removeTmpDir(root);
});

const DOORS = ["the header's «+»", "the tab strip's «+»", "⌘T"] as const;
type Door = (typeof DOORS)[number];

const newTabs = (page: Page) => page.locator('[data-testid^="pane-tab-"][data-pane-id^="browser:"]:visible');
const studioWindow = (page: Page) => page.locator(`[data-testid="project-window"][data-project-path="${studio}"]`);

/** `strip`: the row of tabs the person works in, the project's or the window's own. */
async function go(page: Page, door: Door, strip: Locator) {
  if (door === "⌘T") return page.keyboard.press("Meta+t");
  if (door === "the tab strip's «+»") return strip.getByTestId("new-tab-button").first().click();
  // A torn-off window starts with the column closed.
  const reopen = page.getByTestId("sidebar-reopen").filter({ visible: true });
  if (await reopen.count()) await reopen.first().click();
  return page.locator('[aria-label="Topics sidebar"] [data-testid="new-tab-button"]').first().click();
}

async function expectOneNewTab(page: Page, door: Door, strip: Locator) {
  const had = await newTabs(page).count();
  await go(page, door, strip);
  await expect(newTabs(page), "one tab more, in this window").toHaveCount(had + 1);
  await expect(page.locator('[data-testid="browser-new-tab-input"]:visible')).toBeFocused();
}

async function openStudio(page: Page) {
  await bringTabForward(page.locator(`[data-testid^="pane-tab-"][data-pane-id="project:${encodeURIComponent(studio)}"]`).first());
  await expect(studioWindow(page).locator(`[data-pane-id="chat:${studioChat}"]`)).toBeVisible({ timeout: 15_000 });
}

/** The folder changes and a chat with its browser open goes, with the page there. */
async function studioDay(context: BrowserContext, request: APIRequestContext): Promise<Page> {
  const main = await openWindow(context, "main");
  await goToApp(main);
  await openStudio(main);
  await expect(studioWindow(main).locator(`[data-pane-id="browser:${browsingChat}"]`)).toBeVisible({ timeout: 15_000 });
  symlinkSync(join("scenes", "stone"), join(studio, "Stone"));
  await request.delete(`${E2E_BASE}/api/topics/${browsingChat}`);
  await expect(studioWindow(main).locator(`[data-pane-id="chat:${browsingChat}"]`)).toHaveCount(0, { timeout: 15_000 });
  return main;
}

for (const door of DOORS) {
  test(`in a project, after a chat of it is deleted and the page reloaded: ${door}`, async ({ context, request }) => {
    const main = await studioDay(context, request);
    await main.reload();
    await openStudio(main);
    await expectOneNewTab(main, door, studioWindow(main));
    await expect(studioWindow(main).getByTestId("browser-new-tab-input")).toBeVisible();
  });

  test(`in a project, with a chat of another project in its own window: ${door}`, async ({ context, request }) => {
    const main = await studioDay(context, request);
    await main.evaluate((id) => window.dispatchEvent(new CustomEvent("topics:tear-off", { detail: { paneIds: [id] }, cancelable: true })), clinicChat);
    const { page: torn } = await openAsked(context, main);
    await expect(tabOf(torn, clinicChat)).toBeAttached({ timeout: 15_000 });
    await main.reload();
    await openStudio(main);
    // The last window used is the other one.
    await tabOf(torn, clinicChat).first().click();
    await expectOneNewTab(main, door, studioWindow(main));
    await expect(studioWindow(main).getByTestId("browser-new-tab-input")).toBeVisible();
  });

  test(`in the window of a chat torn off its project: ${door}`, async ({ context, request }) => {
    const main = await studioDay(context, request);
    await main.evaluate((id) => window.dispatchEvent(new CustomEvent("topics:tear-off", { detail: { paneIds: [id] }, cancelable: true })), clinicChat);
    const { page: torn } = await openAsked(context, main);
    await expect(tabOf(torn, clinicChat)).toBeAttached({ timeout: 15_000 });
    await tabOf(torn, clinicChat).first().click();
    await expectOneNewTab(torn, door, torn.getByRole("main"));
    // The window that has the project is left as it was.
    await expect(studioWindow(main)).toBeVisible();
    await expect(main.locator('[data-testid="browser-new-tab-input"]:visible')).toHaveCount(0);
  });
}

/** From the window of a chat torn off `studio`, something is asked of the project,
 *  which the main window has: that window comes forward and opens it. */
async function askProjectFromTorn(context: BrowserContext, press: (torn: Page) => Promise<void>): Promise<{ main: Page; torn: Page }> {
  const main = await openWindow(context, "main");
  await goToApp(main);
  await openStudio(main);
  await main.evaluate((id) => window.dispatchEvent(new CustomEvent("topics:tear-off", { detail: { paneIds: [id] }, cancelable: true })), studioChat);
  const { page: torn } = await openAsked(context, main);
  await expect(tabOf(torn, studioChat)).toBeAttached({ timeout: 15_000 });
  // The project is behind another tab over there, so that "in front" means something.
  await main.locator(`[data-testid^="pane-tab-"][data-pane-id="project:${encodeURIComponent(clinic)}"]`).first().click();
  await torn.getByTestId("sidebar-reopen").filter({ visible: true }).first().click();
  await press(torn);
  await expect.poll(async () => (await calls(torn, "window_show_pane")).length, { message: "the window that has the project is asked", timeout: 5_000 }).toBe(1);
  const [sent] = await calls(torn, "window_show_pane");
  expect(sent).toMatchObject({ label: "main", pane: `project:${encodeURIComponent(studio)}`, adopt: false, data: { inProject: studio } });
  // The shell passes it on as it is.
  await main.evaluate((d) => window.dispatchEvent(new CustomEvent("topics:show-pane", { detail: { paneId: d.pane, adopt: d.adopt, pane: d.data } })), sent);
  await expect(studioWindow(main)).toBeVisible({ timeout: 15_000 });
  return { main, torn };
}

test("the «+» on the row of a project that is in the main window", async ({ context }) => {
  const { main, torn } = await askProjectFromTorn(context, async (page) => {
    const name = projectRow(page, "studio");
    await name.hover();
    await name.locator('xpath=ancestor::*[.//button[@data-testid="new-tab-button"]][1]').getByTestId("new-tab-button").first().click();
  });
  await expect(studioWindow(main).getByTestId("browser-new-tab-input")).toBeVisible({ timeout: 15_000 });
  await expect(newTabs(torn), "nothing opened here").toHaveCount(0);
  await expect(tabOf(torn, studioChat)).toBeAttached();
});

test("the board on the row of a project that is in the main window", async ({ context, request }) => {
  const board = boardIdFor(studio);
  await ensureBoardProject(request, board);
  const made = await request.post(`${E2E_BASE}/api/boards/${board}/tasks`, { data: { text: "Rivedere la pagina", status: "todo" } });
  expect(made.ok(), await made.text()).toBe(true);
  const task = (await made.json()) as { id: string };
  try {
    const { main, torn } = await askProjectFromTorn(context, async (page) => {
      // With a mouse the row's circle takes the place of its last pill: the board is in the menu.
      await page.getByTestId("project-toggle-studio").click({ button: "right" });
      await page.getByTestId("project-open-board").click();
    });
    expect((await calls(torn, "window_show_pane"))[0]).toMatchObject({ data: { type: "kanban" } });
    await expect(studioWindow(main).locator('[data-pane-id^="kanban"][data-active="true"], [data-pane-id*="kanban"][data-active="true"]').first()).toBeVisible({ timeout: 15_000 });
  } finally {
    await deleteTask(request, board, task.id).catch(() => {});
  }
});
