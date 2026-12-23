/**
 * The tabs INSIDE a project (terminal, file, browser, views) across windows:
 * they leave, stay tabs of their project, and come back into it. Two pages on
 * one server, the shell faked; the terminal is a real process.
 *
 * @covers WINDOW-06, WINDOW-07
 */
import { expect, test, type APIRequestContext, type BrowserContext, type Page } from "@playwright/test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { goToApp } from "./helpers";
import { createTerminalSession, createTopic, deleteTerminalSession, deleteTopic, getTerminalSessionBuffer, resetPaneStore, seedProjectInnerPanes, seedProjectPane } from "./helpers/api-fixtures";
import { canonicalTmpDir, removeTmpDir } from "./helpers/file-project";
import { E2E_BASE } from "./helpers/test-server";
import { calls, closeAsked, openAsked, openWindow, shot, tabOf } from "./helpers/two-windows";
import { waitForLayoutSettled } from "./helpers/layout";
import { hermetic } from "./fixtures/hermetic";

hermetic(test);
test.use({ serviceWorkers: "block", locale: "it-IT", viewport: { width: 1440, height: 900 } });
test.describe.configure({ timeout: 90_000 });

const ROOT = canonicalTmpDir("e2e-project-tabs");
const PROJECT = join(ROOT, "sito-armonia");
const FILE = join(PROJECT, "testi.md.txt");
const FILE_TAB = "file:7f3c1f8e-1111-4222-8333-444455556666";
const BROWSER_TAB = "browser:anteprima";
const TREE_TAB = `files:${encodeURIComponent(PROJECT)}`;
let chatId = "";
let sessionId = "";
let terminalTab = "";

test.beforeEach(async ({ request }) => {
  mkdirSync(PROJECT, { recursive: true });
  writeFileSync(FILE, "Prima riga\n");
  chatId = (await createTopic(request, "Rifinire la landing", { projectPath: PROJECT })).id;
  sessionId = (await createTerminalSession(request, { cwd: PROJECT, name: "dev:client" })).id;
  terminalTab = `terminal:${sessionId}`;
  await resetPaneStore(request, []);
  await seedProjectInnerPanes(request, PROJECT, [
    { id: terminalTab, type: "terminal", title: "dev:client" },
    { id: FILE_TAB, type: "file", title: "testi.md.txt", filePath: FILE } as never,
    { id: BROWSER_TAB, type: "browser", title: "Anteprima", url: "http://127.0.0.1:9/", titleSource: "user" },
    { id: TREE_TAB, type: "files", title: "File" },
  ], [chatId]);
  await seedProjectPane(request, PROJECT);
});
test.afterEach(async ({ request }) => {
  await deleteTerminalSession(request, sessionId);
  await deleteTopic(request, chatId);
});
test.afterAll(() => removeTmpDir(ROOT));

const inProject = (page: Page, id: string) => page.getByTestId("project-window").locator(`[data-pane-id="${id}"]`);
const sidebar = (page: Page) => page.locator('[aria-label="Topics sidebar"]');

async function openProject(context: BrowserContext): Promise<Page> {
  const main = await openWindow(context, "main");
  await goToApp(main);
  await main.getByTestId("project-toggle-sito-armonia").click();
  for (const id of [terminalTab, FILE_TAB, BROWSER_TAB, TREE_TAB]) await expect(inProject(main, id)).toBeAttached({ timeout: 15_000 });
  return main;
}

const tearOff = (page: Page, id: string) =>
  page.evaluate((paneId) => window.dispatchEvent(new CustomEvent("topics:tear-off", { detail: { paneIds: [paneId] }, cancelable: true })), id);

for (const kind of ["terminal", "file", "browser", "files"] as const) {
  test(`a project's ${kind} tab gets its window, is marked under its project, and comes back into it`, async ({ context }) => {
    const id = { terminal: terminalTab, file: FILE_TAB, browser: BROWSER_TAB, files: TREE_TAB }[kind];
    const main = await openProject(context);
    await tearOff(main, id);
    const { page: torn, spaceId } = await openAsked(context, main);
    await expect(tabOf(torn, id)).toBeAttached({ timeout: 15_000 });
    await expect(inProject(main, id)).toHaveCount(0);
    // The tabs left behind are all there.
    for (const other of [terminalTab, FILE_TAB, BROWSER_TAB, TREE_TAB]) if (other !== id) await expect(inProject(main, other)).toBeAttached();
    // Drawn as itself, on its project.
    if (kind === "file") await expect(torn.getByTestId("file-pane")).toContainText("Prima riga", { timeout: 15_000 });
    if (kind === "files") await expect(torn.getByRole("treeitem", { name: /testi\.md/ }).first()).toBeVisible({ timeout: 15_000 });
    if (kind === "terminal") await expect(torn.locator(".xterm").first()).toBeVisible({ timeout: 15_000 });

    // Marked in the column, inside the project's card; a click goes there.
    const mark = sidebar(main).locator("[data-project-island] [data-elsewhere]");
    await expect(mark).toHaveCount(1);
    await main.mouse.move(900, 700);
    await shot(main, `project-${kind}-elsewhere`);
    await shot(torn, `project-${kind}-window`);
    // The name, not the mark: under the pointer the closing circle covers it.
    await mark.locator("xpath=ancestor::*[contains(concat(' ', @class, ' '), ' row-card ')][1]").locator("[data-row-name]").click();
    await expect.poll(() => calls(main, "window_show_pane")).toEqual([{ label: "space-1", pane: id, adopt: false, data: null }]);
    await expect(tabOf(main, id)).toHaveCount(0);

    await closeAsked(main, torn, spaceId);
    await expect(inProject(main, id)).toBeAttached({ timeout: 15_000 });
    await expect(tabOf(main, id)).toHaveCount(1);
    await expect(sidebar(main).locator("[data-elsewhere]")).toHaveCount(0);
  });
}

test("the terminal's process is the same through the whole trip", async ({ context, request }) => {
  const main = await openProject(context);
  const before = await typedPid(main, request, "avanti");
  await tearOff(main, terminalTab);
  const { page: torn, spaceId } = await openAsked(context, main);
  await expect(torn.locator(".xterm").first()).toBeVisible({ timeout: 15_000 });
  expect(await typedPid(torn, request, "fuori")).toBe(before);
  await closeAsked(main, torn, spaceId);
  await expect(inProject(main, terminalTab)).toBeAttached({ timeout: 15_000 });
  expect(await typedPid(main, request, "ritorno")).toBe(before);
  // Out again at once: the mark its return left behind must not close it there.
  await tearOff(main, terminalTab);
  await expect.poll(async () => (await calls(main, "window_detach_space")).length).toBe(2);
  const again = (await openAsked(context, main)).page;
  await expect(again.locator(".xterm").first()).toBeVisible({ timeout: 15_000 });
  expect(await typedPid(again, request, "ancora")).toBe(before);
});

test("text typed in a file and not saved goes along, both ways", async ({ context }) => {
  const main = await openProject(context);
  await inProject(main, FILE_TAB).click();
  const editor = (page: Page) => page.getByTestId("file-pane").locator(".cm-content");
  await editor(main).click();
  await main.keyboard.press("ControlOrMeta+End");
  await main.keyboard.type("non salvata");
  await tearOff(main, FILE_TAB);
  const { page: torn, spaceId } = await openAsked(context, main);
  await expect(editor(torn)).toContainText("non salvata", { timeout: 15_000 });
  await editor(torn).click();
  await torn.keyboard.press("ControlOrMeta+End");
  await torn.keyboard.type(" e poi altro");
  await expect.poll(() => torn.evaluate(() => Object.entries(localStorage).filter(([k]) => k.startsWith("carried-edit:")).map(([, v]) => v).join())).toContain("e poi altro");
  await closeAsked(main, torn, spaceId);
  await inProject(main, FILE_TAB).click();
  await expect(editor(main)).toContainText("non salvata e poi altro", { timeout: 15_000 });
});

test("a project's chat goes back with Riporta, alive and not archived", async ({ context, request }) => {
  const main = await openProject(context);
  await tearOff(main, chatId);
  const { page: torn } = await openAsked(context, main);
  await expect(tabOf(torn, chatId)).toBeAttached({ timeout: 15_000 });
  await expect(inProject(main, `chat:${chatId}`)).toHaveCount(0);
  await main.evaluate((id) => window.dispatchEvent(new CustomEvent("topics:show-pane", { detail: { paneId: id, adopt: true, pane: null } })), chatId);
  await expect(inProject(main, `chat:${chatId}`)).toBeAttached({ timeout: 15_000 });
  // The emptied window asks to close, and the server has not taken the move for a close.
  await expect.poll(async () => (await calls(torn, "window_close_self")).length, { timeout: 15_000 }).toBeGreaterThan(0);
  const topic = await (await request.get(`${E2E_BASE}/api/topics/${chatId}`)).json() as { archived?: boolean };
  expect(topic.archived ?? false).toBe(false);
});

test("if the window does not open the tab is still in its project", async ({ context }) => {
  const main = await openProject(context);
  await main.evaluate(() => { document.documentElement.dataset.noWindows = "1"; });
  await tearOff(main, terminalTab);
  await expect.poll(async () => (await calls(main, "window_detach_space")).length).toBe(1);
  await expect(inProject(main, terminalTab)).toBeAttached({ timeout: 15_000 });
  await expect(tabOf(main, terminalTab)).toHaveCount(1);
});

test("a second tab of the project dropped on the window joins the first; Riporta sends one back", async ({ context }) => {
  const main = await openProject(context);
  await tearOff(main, FILE_TAB);
  const { page: torn } = await openAsked(context, main);
  await expect(tabOf(torn, FILE_TAB)).toBeAttached({ timeout: 15_000 });
  // The shell's message for a drop: the tab comes with it, this page has never seen it.
  await torn.evaluate(([id, project]) => window.dispatchEvent(new CustomEvent("topics:show-pane", {
    detail: { paneId: id, adopt: true, pane: { id, type: "terminal", title: "dev:client", projectPath: project, stableKey: `project-tab:${id}` } },
  })), [terminalTab, PROJECT]);
  await expect(tabOf(torn, terminalTab)).toBeAttached();
  await expect(inProject(main, terminalTab)).toHaveCount(0);
  await expect(tabOf(main, terminalTab)).toHaveCount(0);

  await tabOf(torn, FILE_TAB).click();
  const back = torn.getByTestId("window-reattach");
  await expect(back).toHaveText("Riporta");
  for (const width of [375, 768, 3440, 1440]) {
    await torn.setViewportSize({ width, height: 900 });
    await expect(back).toBeInViewport({ ratio: 1 });
    await waitForLayoutSettled(torn);
    await shot(torn, `reattach-${width}`);
  }
  await back.click();
  await expect.poll(() => calls(torn, "window_show_pane")).toEqual([{ label: "main", pane: FILE_TAB, adopt: true, data: null }]);
  // The shell passes it on to the main page.
  await main.evaluate((id) => window.dispatchEvent(new CustomEvent("topics:show-pane", { detail: { paneId: id, adopt: true, pane: null } })), FILE_TAB);
  await expect(inProject(main, FILE_TAB)).toBeAttached({ timeout: 15_000 });
  await expect(tabOf(torn, FILE_TAB)).toHaveCount(0);
  await expect(tabOf(torn, terminalTab)).toBeAttached();
  await expect(main.getByTestId("window-reattach")).toHaveCount(0);
});

/** The process behind the terminal, asked to the shell itself. */
async function typedPid(page: Page, request: APIRequestContext, mark: string): Promise<string> {
  const tab = tabOf(page, terminalTab);
  await tab.click();
  await page.locator(".xterm").first().click();
  await page.keyboard.type(`echo ${mark}-$$-end`);
  await page.keyboard.press("Enter");
  const read = async () => (await getTerminalSessionBuffer(request, sessionId)).match(new RegExp(`${mark}-(\\d+)-end`))?.[1] ?? "";
  await expect.poll(read, { timeout: 15_000 }).not.toBe("");
  return read();
}
