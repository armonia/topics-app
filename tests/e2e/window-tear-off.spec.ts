/**
 * Tabs across windows, on two real pages that share one server. The shell is
 * faked: this proves what each page does with the shell's answers. The pointer,
 * the drag and the real windows are checked by
 * `desktop-tauri/src-tauri/examples/window_tear_off.rs`.
 *
 * @covers WINDOW-01, WINDOW-02, WINDOW-03, WINDOW-04, WINDOW-05
 */
import { expect, test, type BrowserContext, type Page } from "@playwright/test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { goToApp } from "./helpers";
import { createTopic, deleteTopic, resetPaneStore, seedProjectInnerChats, seedProjectPane } from "./helpers/api-fixtures";
import { fakeTauriShell } from "./helpers/fake-tauri-shell";
import { canonicalTmpDir, removeTmpDir } from "./helpers/file-project";
import { waitForLayoutSettled } from "./helpers/layout";
import { hermetic } from "./fixtures/hermetic";

hermetic(test);
test.use({ serviceWorkers: "block", locale: "it-IT", viewport: { width: 1440, height: 900 } });

const ROOT = canonicalTmpDir("e2e-tear-off");
const PROJECT = join(ROOT, "sito-armonia");
const CHAT = "Menu: larghezze uguali";
const OTHER = "Nuvola più realistica";
const IN_PROJECT = "Rifinire la landing";
// Two whole apps per test, sometimes on a browser across the network.
test.describe.configure({ timeout: 90_000 });
let chatId = "";
let otherId = "";
let projectChatId = "";

test.beforeEach(async ({ request }) => {
  mkdirSync(PROJECT, { recursive: true });
  chatId = (await createTopic(request, CHAT)).id;
  otherId = (await createTopic(request, OTHER)).id;
  projectChatId = (await createTopic(request, IN_PROJECT, { projectPath: PROJECT })).id;
  await resetPaneStore(request, [chatId, otherId]);
});
test.afterEach(async ({ request }) => {
  for (const id of [chatId, otherId, projectChatId]) if (id) await deleteTopic(request, id);
});
test.afterAll(() => removeTmpDir(ROOT));

interface Call { cmd: string; args: Record<string, unknown> }
type Shell = Window & { __calls: Call[]; __endDrag?: (outcome: unknown) => void };

const MAC = { platform: "MacIntel", brand: "macOS" };
const WINDOWS = { platform: "Win32", brand: "Windows" };

async function openWindow(context: BrowserContext, label: string, saved: Record<string, unknown> = {}, system = MAC): Promise<Page> {
  const page = await context.newPage();
  await fakeTauriShell(page, ({ value, system }) => {
    Object.defineProperty(navigator, "platform", { get: () => system.platform });
    // The browser can run on the Windows PC, and says so in both places.
    Object.defineProperty(navigator, "userAgentData", { get: () => ({ platform: system.brand }) });
    const w = window as unknown as Shell;
    w.__calls = [];
    return (cmd: string, args?: unknown) => {
      w.__calls.push({ cmd, args: (args ?? {}) as Record<string, unknown> });
      if (cmd === "window_drag_track") return new Promise((done) => { w.__endDrag = done; });
      if (cmd === "window_detach_space") return "space-1";
      if (cmd === "window_show_pane" || cmd === "window_focus_label") return true;
      if (cmd === "window_spaces_saved") return value;
      return null;
    };
  }, { value: saved, system }, label);
  return page;
}

const calls = (page: Page, cmd: string) => page.evaluate((name) => (window as unknown as Shell).__calls.filter((c) => c.cmd === name).map((c) => c.args), cmd);
const rowOf = (page: Page, name: string) => page.locator('[aria-label="Topics sidebar"]').getByRole("treeitem", { name, exact: true });
/** The tab itself, in the strip of the window. */
const tabOf = (page: Page, id: string) => page.locator(`[data-pane-id="${id}"]`);

/** Start a real drag of a row and answer it as the shell would. */
async function dragRow(page: Page, name: string, outcome: Record<string, unknown>, whileAway?: () => Promise<void>) {
  const before = (await calls(page, "window_drag_track")).length;
  const box = (await rowOf(page, name).boundingBox())!;
  await page.mouse.move(box.x + 60, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + 90, box.y + box.height / 2 + 6, { steps: 4 });
  await expect.poll(async () => (await calls(page, "window_drag_track")).length).toBe(before + 1);
  if (whileAway) {
    await page.evaluate(() => window.dispatchEvent(new CustomEvent("topics:drag-away", { detail: { away: true } })));
    await whileAway();
    await page.evaluate(() => window.dispatchEvent(new CustomEvent("topics:drag-away", { detail: { away: false } })));
  }
  await page.evaluate((o) => (window as unknown as Shell).__endDrag!(o), outcome);
  await page.mouse.up();
}

const shot = async (page: Page, name: string) => {
  if (process.env.SHOTS_DIR) await page.screenshot({ path: join(process.env.SHOTS_DIR, `${name}.png`) });
};

/** The window the shell would open for the group just asked for. */
async function openAsked(context: BrowserContext, main: Page): Promise<{ page: Page; spaceId: string }> {
  await expect.poll(async () => (await calls(main, "window_detach_space")).length).toBeGreaterThan(0);
  const spaceId = String((await calls(main, "window_detach_space")).at(-1)!.space);
  const page = await openWindow(context, "space-1");
  await page.goto(`/?space=${encodeURIComponent(spaceId)}`);
  return { page, spaceId };
}

const closeAsked = async (main: Page, torn: Page, spaceId: string) => {
  await main.evaluate((id) => window.dispatchEvent(new CustomEvent("topics:space-window-closed", { detail: { spaceId: id } })), spaceId);
  await torn.close();
};

async function openMain(context: BrowserContext, system = MAC): Promise<Page> {
  const main = await openWindow(context, "main", {}, system);
  await goToApp(main);
  await expect(rowOf(main, CHAT)).toBeVisible({ timeout: 15_000 });
  return main;
}

test("a chat dragged out opens in its window, is marked here, and comes back when the window closes", async ({ context }) => {
  const main = await openMain(context);
  await dragRow(main, CHAT, { kind: "outside", x: 1200, y: 300 }, async () => {
    await expect(main.locator("[data-drag-away]")).toHaveCount(1);
    await shot(main, "dragging-1440");
  });
  const { page: torn, spaceId } = await openAsked(context, main);
  expect((await calls(main, "window_detach_space"))[0]).toMatchObject({ x: 1200, y: 300 });
  await expect(tabOf(torn, chatId)).toBeAttached({ timeout: 15_000 });
  await expect(tabOf(torn, otherId)).toHaveCount(0);
  await expect(main.locator("[data-drag-away]")).toHaveCount(0);

  // Marked in the main window, and only that one.
  await expect(rowOf(main, CHAT).locator("[data-elsewhere]")).toBeVisible();
  await expect(rowOf(main, OTHER).locator("[data-elsewhere]")).toHaveCount(0);
  await expect(tabOf(main, chatId)).toHaveCount(0);
  await shot(torn, "torn-1440");

  // A click goes there and opens nothing here.
  await rowOf(main, CHAT).click();
  await expect.poll(() => calls(main, "window_show_pane")).toEqual([{ label: "space-1", pane: chatId, adopt: false }]);
  await expect(tabOf(main, chatId)).toHaveCount(0);

  await closeAsked(main, torn, spaceId);
  await expect(rowOf(main, CHAT).locator("[data-elsewhere]")).toHaveCount(0);
  await expect(tabOf(main, chatId)).toBeAttached();
});

test("the mark fits the row at every width", async ({ context }) => {
  const main = await openMain(context);
  await dragRow(main, CHAT, { kind: "outside", x: 1200, y: 300 });
  await openAsked(context, main);
  const mark = rowOf(main, CHAT).locator("[data-elsewhere]");
  await expect(mark).toBeVisible({ timeout: 15_000 });
  for (const width of [3440, 1440, 768, 375]) {
    await main.setViewportSize({ width, height: 900 });
    // Off the row: under the pointer the closing circle takes the mark's place.
    await main.mouse.move(width - 40, 600);
    await main.mouse.move(width - 60, 620);
    if (width === 375) await main.locator('[data-testid="sidebar-toggle"]:visible, [data-testid="sidebar-reopen"]:visible').first().click();
    await expect(mark).toBeInViewport();
    await waitForLayoutSettled(main);
    // Not only there: seen, with nothing drawn in its place.
    await expect.poll(() => mark.evaluate((el) => Number(getComputedStyle(el.closest(".row-trail")!).opacity))).toBe(1);
    const [row, box] = [(await rowOf(main, CHAT).boundingBox())!, (await mark.boundingBox())!];
    expect(box.x + box.width).toBeLessThanOrEqual(row.x + row.width);
    await shot(main, `elsewhere-${width}`);
  }
});

test("Esc, and a drag that ends inside, move and close nothing", async ({ context }) => {
  const main = await openMain(context);
  for (const kind of ["cancelled", "inside", "unsupported"]) {
    await dragRow(main, CHAT, { kind, x: 0, y: 0 });
    // The page's own dragend at 0,0 must not count either.
    await main.evaluate(() => window.dispatchEvent(new DragEvent("dragend", { clientX: 0, clientY: 0 })));
  }
  expect(await calls(main, "window_detach_space")).toEqual([]);
  await expect(tabOf(main, chatId)).toBeAttached();
  await expect(tabOf(main, otherId)).toBeAttached();
});

test("a project's chat gets its window and goes back into its project", async ({ context, request }) => {
  await seedProjectPane(request, PROJECT);
  await seedProjectInnerChats(request, PROJECT, [projectChatId]);
  const main = await openMain(context);
  const project = main.getByTestId("project-toggle-sito-armonia");
  await expect(project).toBeVisible({ timeout: 15_000 });
  await project.click();
  await expect(rowOf(main, IN_PROJECT)).toBeVisible();
  await dragRow(main, IN_PROJECT, { kind: "outside", x: 900, y: 200 });
  const { page: torn, spaceId } = await openAsked(context, main);
  await expect(tabOf(torn, projectChatId)).toBeAttached({ timeout: 15_000 });
  await expect(rowOf(main, IN_PROJECT).locator("[data-elsewhere]")).toBeVisible();
  const here = main.locator(`[data-pane-id="${projectChatId}"], [data-pane-id="chat:${projectChatId}"]`);
  await expect(here).toHaveCount(0);
  await closeAsked(main, torn, spaceId);
  await expect(rowOf(main, IN_PROJECT).locator("[data-elsewhere]")).toHaveCount(0);
  await expect(main.getByTestId("project-window")).toBeVisible();
  await expect(here.first()).toBeAttached();
});

test("the board in another window: the tile brings that window forward", async ({ context }) => {
  const main = await openMain(context);
  const tile = main.getByTestId("sidebar-board-generale");
  await tile.click();
  await expect(tabOf(main, "__board__")).toBeAttached();
  await main.evaluate(() => window.dispatchEvent(new CustomEvent("topics:tear-off", { detail: { paneIds: ["__board__"] }, cancelable: true })));
  const { page: torn } = await openAsked(context, main);
  await expect(tile.locator("[data-elsewhere]")).toBeVisible({ timeout: 15_000 });
  await tile.click();
  await expect.poll(() => calls(main, "window_show_pane")).toEqual([{ label: "space-1", pane: "__board__", adopt: false }]);
  await expect(tabOf(main, "__board__")).toHaveCount(0);
  await torn.close();
});

test("a whole project in another window: its row brings that window forward", async ({ context, request }) => {
  const paneId = await seedProjectPane(request, PROJECT);
  const main = await openMain(context);
  const project = main.getByTestId("project-toggle-sito-armonia");
  await expect(project).toBeVisible({ timeout: 15_000 });
  await main.evaluate((id) => window.dispatchEvent(new CustomEvent("topics:tear-off", { detail: { paneIds: [id] }, cancelable: true })), paneId);
  const { page: torn } = await openAsked(context, main);
  await expect(torn.getByTestId("project-window")).toBeVisible({ timeout: 15_000 });
  await expect(main.locator('[aria-label="Topics sidebar"] [data-elsewhere]')).toHaveCount(1);
  await expect(main.getByTestId("project-window")).toHaveCount(0);
  await project.click();
  await expect.poll(() => calls(main, "window_show_pane")).toEqual([{ label: "space-1", pane: paneId, adopt: false }]);
  await expect(main.getByTestId("project-window")).toHaveCount(0);
});

test("a tab dropped on the main window moves there, and the emptied window closes", async ({ context }) => {
  const main = await openMain(context);
  await dragRow(main, CHAT, { kind: "outside", x: 1200, y: 300 });
  const { page: torn } = await openAsked(context, main);
  await expect(tabOf(torn, chatId)).toBeAttached({ timeout: 15_000 });
  // What the shell does with the answer "the main window": tell that page.
  await main.evaluate((id) => window.dispatchEvent(new CustomEvent("topics:show-pane", { detail: { paneId: id, adopt: true } })), chatId);
  await expect(tabOf(main, chatId)).toBeAttached();
  await expect.poll(async () => (await calls(torn, "window_close_self")).length, { timeout: 15_000 }).toBeGreaterThan(0);
});

test("a restart reopens the window without the focus, and forgets a group that is gone", async ({ context }) => {
  const main = await openMain(context);
  await dragRow(main, CHAT, { kind: "outside", x: 1200, y: 300 });
  const { page: torn, spaceId } = await openAsked(context, main);
  await expect(tabOf(torn, chatId)).toBeAttached({ timeout: 15_000 });
  await torn.close();
  await main.close();

  const frame = { x: 10, y: 20, w: 900, h: 700 };
  const again = await openWindow(context, "main", { [spaceId]: frame, "space:window-gone": frame });
  await goToApp(again);
  await expect.poll(() => calls(again, "window_detach_space"), { timeout: 15_000 })
    .toEqual([{ space: spaceId, x: 10, y: 20, width: 900, height: 700, focus: false }]);
  await expect.poll(() => calls(again, "window_space_forget")).toEqual([{ space: "space:window-gone" }]);
  expect(await calls(again, "window_focus_label")).toEqual([]);
});

test("a tab torn off right after the start stays in its window past the cleanup of the lost ones", async ({ context }) => {
  const main = await openMain(context);
  await dragRow(main, CHAT, { kind: "outside", x: 1200, y: 300 });
  await expect(tabOf(main, chatId)).toHaveCount(0);
  // Its window is slow to open: nobody has announced it when the cleanup runs
  // (`HOMELESS_GRACE_MS`, 10 s from the start). Time itself is the subject.
  await expect.poll(() => main.evaluate(() => performance.now()), { timeout: 30_000, intervals: [1_000] }).toBeGreaterThan(20_000);
  await expect(tabOf(main, chatId)).toHaveCount(0);
});

test("a group whose window did not come back returns to the main window", async ({ context }) => {
  const main = await openMain(context);
  await dragRow(main, CHAT, { kind: "outside", x: 1200, y: 300 });
  const { page: torn } = await openAsked(context, main);
  await expect(tabOf(torn, chatId)).toBeAttached({ timeout: 15_000 });
  await torn.close();
  await main.close();
  const again = await openWindow(context, "main");
  await goToApp(again);
  await expect(tabOf(again, chatId)).toBeAttached({ timeout: 30_000 });
});

test("on Windows the menu opens the pop-out it always did, and no drag is followed", async ({ context }) => {
  const main = await openMain(context, WINDOWS);
  await rowOf(main, CHAT).click({ button: "right" });
  await main.getByRole("menuitem", { name: "Apri in nuova finestra" }).click();
  await expect.poll(async () => (await calls(main, "window_detach")).length).toBe(1);
  expect(await calls(main, "window_detach_space")).toEqual([]);
  expect(await calls(main, "window_drag_track")).toEqual([]);
});

test("the only tab of the main window torn off: the main one stays up, empty, and takes it back", async ({ context, request }) => {
  await resetPaneStore(request, [chatId]);
  const main = await openMain(context);
  await rowOf(main, CHAT).click();
  await expect(tabOf(main, chatId)).toBeAttached();
  await dragRow(main, CHAT, { kind: "outside", x: 1200, y: 300 });
  const { page: torn, spaceId } = await openAsked(context, main);
  await expect(tabOf(torn, chatId)).toBeAttached({ timeout: 15_000 });
  await expect(rowOf(main, CHAT).locator("[data-elsewhere]")).toBeAttached({ timeout: 15_000 });
  await expect(main.getByText("Topics si è fermata")).toHaveCount(0);
  await expect(tabOf(main, chatId)).toHaveCount(0);
  await closeAsked(main, torn, spaceId);
  await expect(tabOf(main, chatId)).toBeAttached({ timeout: 15_000 });
  await expect(main.getByText("Topics si è fermata")).toHaveCount(0);
});
