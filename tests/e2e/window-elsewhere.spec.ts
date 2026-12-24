/**
 * A torn-off tab is never dead: where its window is not open, it is shown where
 * the person clicks. On the web, on a phone, and in an app from before the window
 * commands (WINDOW-03). Then what a card and an idle editor do with unsaved text
 * (WINDOW-08).
 *
 * @covers WINDOW-03, WINDOW-08
 */
import { expect, test, type APIRequestContext, type BrowserContext, type Page } from "@playwright/test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { goToApp } from "./helpers";
import { createTopic, deleteTask, deleteTopic, resetPaneStore, seedProjectInnerPanes, seedProjectPane } from "./helpers/api-fixtures";
import { boardIdFor, ensureBoardProject } from "./helpers/board-project";
import { canonicalTmpDir, removeTmpDir } from "./helpers/file-project";
import { E2E_BASE } from "./helpers/test-server";
import { calls, openWindow, rowOf, shot, tabOf } from "./helpers/two-windows";
import { hermetic } from "./fixtures/hermetic";

hermetic(test);
test.use({ serviceWorkers: "block", locale: "it-IT", viewport: { width: 1440, height: 900 } });
test.describe.configure({ timeout: 90_000 });

const CHAT = "Menu: larghezze uguali";
const OTHER = "Nuvola più realistica";
const TORN = "space:window-7f3c1f8e-1111-4222-8333-444455556666";
const GROUP = "space:lavoro";
const ROOT = canonicalTmpDir("e2e-elsewhere");
const SITE = join(ROOT, "sito-armonia");
let chatId = "";
let otherId = "";

test.beforeEach(async ({ request }) => {
  mkdirSync(SITE, { recursive: true });
  chatId = (await createTopic(request, CHAT)).id;
  otherId = (await createTopic(request, OTHER)).id;
  await resetPaneStore(request, [otherId, chatId]);
});
test.afterEach(async ({ request }) => {
  for (const id of [chatId, otherId]) await deleteTopic(request, id);
});
test.afterAll(() => removeTmpDir(ROOT));

const PANES = `${E2E_BASE}/api/ui-state/pane-store-v2`;
/** The chat is in a group that has, or had, a window of its own. */
async function putIn(request: APIRequestContext, spaceId: string) {
  const { value } = await (await request.get(PANES)).json() as { value: { panes: Record<string, object>; spaces?: object } };
  value.panes[chatId] = { ...value.panes[chatId], spaceId };
  value.spaces = { [spaceId]: { id: spaceId, name: "Lavoro", order: 1, updatedAt: Date.now() } };
  expect((await request.put(PANES, { data: value })).ok()).toBe(true);
}
const spaceOf = async (request: APIRequestContext) =>
  ((await (await request.get(PANES)).json()) as { value: { panes: Record<string, { spaceId?: string }> } }).value.panes[chatId]?.spaceId;
const chatPanel = (page: Page) => page.locator(`[data-testid="chat-panel"][data-chat-topic-id="${chatId}"]`);
const clickRow = async (page: Page, width: number) => {
  if (width === 375) await page.locator('[data-testid="sidebar-toggle"]:visible, [data-testid="sidebar-reopen"]:visible').first().click();
  await rowOf(page, CHAT).click();
};
async function openTornWindow(context: BrowserContext, spaceId: string) {
  const torn = await openWindow(context, "space-1");
  await torn.goto(`/?space=${encodeURIComponent(spaceId)}`);
  await expect(tabOf(torn, chatId)).toBeAttached({ timeout: 15_000 });
  return torn;
}

for (const width of [1440, 375]) {
  for (const spaceId of [TORN, GROUP]) {
    test(`from the web at ${width}, a click opens a tab whose window is on a computer (${spaceId === TORN ? "torn off" : "a group"})`, async ({ context, request }) => {
      await putIn(request, spaceId);
      await openTornWindow(context, spaceId);
      const web = await context.newPage();
      await web.setViewportSize({ width, height: 900 });
      await goToApp(web);
      await clickRow(web, width);
      await expect(chatPanel(web)).toBeVisible({ timeout: 15_000 });
      await shot(web, `web-${spaceId === TORN ? "torn" : "group"}-${width}`);
      // It stays, and nothing was taken from the window that has it.
      expect(await spaceOf(request)).toBe(spaceId);
      await expect(chatPanel(web)).toBeVisible();
    });
  }
}

test("an app without the window commands shows a tab whose window is gone, and tears off as it always did", async ({ context, request }) => {
  await putIn(request, TORN);
  const main = await openWindow(context, "main", null);
  await goToApp(main);
  await rowOf(main, CHAT).click();
  await expect(chatPanel(main)).toBeVisible({ timeout: 15_000 });
  await rowOf(main, OTHER).click({ button: "right" });
  await main.getByRole("menuitem", { name: "Apri in nuova finestra" }).click();
  await expect.poll(async () => (await calls(main, "window_detach")).length).toBe(1);
  expect(await calls(main, "window_detach_space")).toEqual([]);
  // Asked once what it can do, not at every click.
  expect((await calls(main, "window_spaces_saved")).length).toBe(1);
  expect(await calls(main, "window_show_pane")).toEqual([]);
});

test("in an app without the window commands, a window that is open comes forward", async ({ context, request }) => {
  await putIn(request, TORN);
  await openTornWindow(context, TORN);
  const main = await openWindow(context, "main", null);
  await goToApp(main);
  await expect(rowOf(main, CHAT).locator("[data-elsewhere]")).toBeVisible({ timeout: 15_000 });
  await rowOf(main, CHAT).click();
  await expect.poll(() => calls(main, "window_focus_label")).toContainEqual({ label: "space-1" });
  await expect(tabOf(main, chatId)).toHaveCount(0);
});

test("in an app without the window commands, «Riporta» takes the tab home", async ({ context, request }) => {
  await putIn(request, TORN);
  const torn = await openWindow(context, "space-1", null);
  await torn.goto(`/?space=${encodeURIComponent(TORN)}`);
  await torn.getByTestId("window-reattach").click({ timeout: 15_000 });
  await expect.poll(() => spaceOf(request), { timeout: 15_000 }).toBeUndefined();
  await expect.poll(() => calls(torn, "window_focus_label")).toContainEqual({ label: "main" });
});

test("a window that this app says it does not have: the tab opens where it was clicked", async ({ context, request }) => {
  await putIn(request, TORN);
  await openTornWindow(context, TORN);
  const main = await openWindow(context, "main");
  await goToApp(main);
  await expect(rowOf(main, CHAT).locator("[data-elsewhere]")).toBeVisible({ timeout: 15_000 });
  await main.evaluate(() => { document.documentElement.dataset.noWindows = "true"; });
  await rowOf(main, CHAT).click();
  await expect(chatPanel(main)).toBeVisible({ timeout: 15_000 });
  expect(await spaceOf(request)).toBe(TORN);
});

test("the title and the subtask half written in a card are there in the next window", async ({ context, request }) => {
  const board = boardIdFor(SITE);
  await ensureBoardProject(request, board);
  const made = await request.post(`${E2E_BASE}/api/boards/${board}/tasks`, { data: { text: "Rifare la scheda prodotto", status: "backlog" } });
  expect(made.ok(), await made.text()).toBe(true);
  const { id } = await made.json() as { id: string };
  const card = (page: Page) => page.getByTestId("task-detail-drawer");
  const open = async (page: Page) => {
    await goToApp(page);
    await page.getByTestId("sidebar-board-generale").click();
    await page.getByTestId("kanban-board").getByText("Rifare la scheda prodotto").first().click({ timeout: 15_000 });
    await expect(card(page)).toBeVisible({ timeout: 15_000 });
  };
  try {
    const first = await context.newPage();
    await open(first);
    const add = (page: Page) => card(page).getByPlaceholder(/sottotask|sotto-attività|subtask/i);
    await card(first).getByTestId("task-details-toggle").click();
    await expect(card(first).getByTestId("task-section-subtasks")).toBeVisible();
    if (!(await add(first).isVisible())) await card(first).getByTestId("task-section-subtasks").click();
    await add(first).fill("Foto nuove");
    await card(first).getByTitle("Clicca per modificare il titolo").first().click();
    const title = (page: Page) => card(page).getByTestId("task-brief-header").locator("textarea");
    await title(first).fill("Rifare la scheda prodotto e le foto");

    const next = await context.newPage();
    await open(next);
    // Someone is writing there: nothing is taken.
    await expect(title(next)).toHaveCount(0);
    await first.close();
    await expect(title(next)).toHaveValue("Rifare la scheda prodotto e le foto", { timeout: 15_000 });
    await expect(add(next)).toHaveValue("Foto nuove");
    const { task } = await (await request.get(`${E2E_BASE}/api/boards/${board}/tasks/${id}`)).json() as { task?: { text: string } };
    if (task) expect(task.text).toBe("Rifare la scheda prodotto");
  } finally {
    await deleteTask(request, board, id);
  }
});

test("an editor nobody touches reads nothing, with another one that has text not saved", async ({ context, request }) => {
  const files = ["appunti.txt", "indice.txt"];
  const tabs = files.map((name, i) => ({ id: `file:7f3c1f8e-1111-4222-8333-44445555666${i}`, type: "file", title: name, filePath: join(SITE, name) }));
  for (const name of files) writeFileSync(join(SITE, name), "Prima riga\n");
  const project = await createTopic(request, "Lavoro in sito", { projectPath: SITE });
  try {
    await resetPaneStore(request, []);
    await seedProjectInnerPanes(request, SITE, tabs as never, [project.id]);
    await seedProjectPane(request, SITE);
    const show = async (page: Page, i: number) => {
      await page.addInitScript(() => {
        const w = window as unknown as { reads: number };
        w.reads = 0;
        const { getItem, key } = Storage.prototype;
        Storage.prototype.getItem = function (k) { if (k.startsWith("unsaved-text:")) w.reads++; return getItem.call(this, k); };
        Storage.prototype.key = function (n) { const k = key.call(this, n); if (k?.startsWith("unsaved-text:")) w.reads++; return k; };
      });
      await goToApp(page);
      await page.getByTestId("project-toggle-sito-armonia").click();
      await page.getByTestId("project-window").filter({ visible: true }).locator(`[data-pane-id="${tabs[i]!.id}"]`).click();
      const editor = page.getByTestId("file-pane").locator(".cm-content").filter({ visible: true });
      await expect(editor).toHaveAttribute("contenteditable", "true", { timeout: 15_000 });
      return editor;
    };
    const writer = await context.newPage();
    const typed = await show(writer, 0);
    await typed.click();
    await writer.keyboard.type("non salvata ");
    const idle = await context.newPage();
    await show(idle, 1);
    const reads = () => idle.evaluate(() => (window as unknown as { reads: number }).reads);
    // The first look is allowed: it is how the text of a dead window is found.
    await expect.poll(reads).toBeGreaterThan(0);
    // Ten seconds by the page's own clock, since nothing is what has to happen.
    const during = await idle.evaluate(() => new Promise<number>((done) => {
      const w = window as unknown as { reads: number };
      setTimeout(() => { const from = w.reads; setTimeout(() => done(w.reads - from), 10_000); }, 2_000);
    }));
    expect(during).toBe(0);
  } finally {
    await deleteTopic(request, project.id);
  }
});
