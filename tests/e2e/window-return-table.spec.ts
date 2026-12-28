/**
 * Every kind of tab, back from its own window by every way there is: one row in
 * the column, where it was, in front when a person asked for it, not doubled,
 * not archived, with its unsaved text and its process. Two pages on one server,
 * the shell faked; the terminal is a real process.
 *
 * @covers WINDOW-09
 */
import { expect, test, type APIRequestContext, type BrowserContext, type Page } from "@playwright/test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { goToApp } from "./helpers";
import { createTerminalSession, createTopic, deleteTerminalSession, deleteTopic, expectProjectTookBack, getTerminalSessionBuffer, resetPaneStore, seedProjectInnerPanes, seedProjectPane } from "./helpers/api-fixtures";
import { canonicalTmpDir, removeTmpDir } from "./helpers/file-project";
import { chooseInTabSheet } from "./helpers/tab-sheet";
import { waitForLayoutSettled } from "./helpers/layout";
import { E2E_BASE } from "./helpers/test-server";
import { calls, closeAsked, openAsked, openWindow, rowOf, tabOf } from "./helpers/two-windows";
import { hermetic } from "./fixtures/hermetic";

hermetic(test);
test.use({ serviceWorkers: "block", locale: "it-IT", viewport: { width: 1440, height: 900 } });
test.describe.configure({ timeout: 90_000 });

const ROOT = canonicalTmpDir("e2e-return-table");
const PROJECT = join(ROOT, "sito-armonia");
const FILE = join(PROJECT, "testi.md.txt");
const FILE_TAB = "file:7f3c1f8e-1111-4222-8333-444455556666";
const BROWSER_TAB = "browser:anteprima";
const LOOSE = "Menu: larghezze uguali";
const IN_PROJECT = "Rifinire la landing";

const KINDS = ["loose chat", "project chat", "project", "terminal", "browser", "file", "board"] as const;
const RETURNS = ["button", "menu", "drag", "window closed", "restart"] as const;
type Kind = (typeof KINDS)[number];

let looseId = "";
let chatId = "";
let sessionId = "";
let projectPaneId = "";

test.beforeEach(async ({ request }) => {
  mkdirSync(PROJECT, { recursive: true });
  writeFileSync(FILE, "Prima riga\n");
  looseId = (await createTopic(request, LOOSE)).id;
  chatId = (await createTopic(request, IN_PROJECT, { projectPath: PROJECT })).id;
  sessionId = (await createTerminalSession(request, { cwd: PROJECT, name: "dev:client" })).id;
  await resetPaneStore(request, [looseId]);
  await seedProjectInnerPanes(request, PROJECT, [
    { id: `terminal:${sessionId}`, type: "terminal", title: "dev:client" },
    { id: FILE_TAB, type: "file", title: "testi.md.txt", filePath: FILE } as never,
    { id: BROWSER_TAB, type: "browser", title: "Anteprima", url: "http://127.0.0.1:9/", titleSource: "user" },
  ], [chatId]);
  projectPaneId = await seedProjectPane(request, PROJECT);
});
test.afterEach(async ({ request }) => {
  await deleteTerminalSession(request, sessionId);
  for (const id of [looseId, chatId]) await deleteTopic(request, id);
});
test.afterAll(() => removeTmpDir(ROOT));

const sidebar = (page: Page) => page.locator('[aria-label="Topics sidebar"]');
/** The names of the column, top to bottom: what "where it was" means. */
const column = (page: Page) => sidebar(page).locator("[data-row-name]").allInnerTexts();
const editor = (page: Page) => page.getByTestId("file-pane").locator(".cm-content");

function subject(kind: Kind) {
  const inner = (id: string) => (page: Page) => page.getByTestId("project-window").locator(`[data-pane-id="${id}"]`);
  const top = (id: string) => (page: Page) => tabOf(page, id);
  const named = (name: string) => (page: Page) => rowOf(page, name);
  const nameOf = (type: string) => (page: Page) => sidebar(page).locator(`[data-row-name="${type}"]`);
  switch (kind) {
    case "loose chat": return { paneId: looseId, tornTab: looseId, home: top(looseId), row: named(LOOSE) };
    case "project chat": return { paneId: chatId, tornTab: chatId, home: inner(`chat:${chatId}`), row: named(IN_PROJECT) };
    case "project": return { paneId: projectPaneId, tornTab: projectPaneId, home: top(projectPaneId), row: (page: Page) => page.getByTestId("project-toggle-sito-armonia") };
    case "terminal": return { paneId: `terminal:${sessionId}`, tornTab: `terminal:${sessionId}`, home: inner(`terminal:${sessionId}`), row: nameOf("terminal") };
    case "browser": return { paneId: BROWSER_TAB, tornTab: BROWSER_TAB, home: inner(BROWSER_TAB), row: nameOf("browser") };
    case "file": return { paneId: FILE_TAB, tornTab: FILE_TAB, home: inner(FILE_TAB), row: (page: Page) => sidebar(page).locator("[data-row-name]", { hasText: "testi.md" }) };
    case "board": return { paneId: "__board__", tornTab: "__board__", home: top("__board__"), row: (page: Page) => page.getByTestId("sidebar-board-generale") };
  }
}

async function openMain(context: BrowserContext): Promise<Page> {
  const main = await openWindow(context, "main");
  await goToApp(main);
  await expect(rowOf(main, LOOSE)).toBeVisible({ timeout: 15_000 });
  await main.getByTestId("project-toggle-sito-armonia").click();
  await expect(rowOf(main, IN_PROJECT)).toBeVisible({ timeout: 15_000 });
  await expect(sidebar(main).locator('[data-row-name="browser"]')).toBeVisible({ timeout: 15_000 });
  return main;
}

/** The process behind the terminal, asked to the shell itself. */
async function typedPid(page: Page, request: APIRequestContext, mark: string): Promise<string> {
  await page.locator(".xterm").first().click();
  await page.keyboard.type(`echo ${mark}-$$-end`);
  await page.keyboard.press("Enter");
  const read = async () => (await getTerminalSessionBuffer(request, sessionId)).match(new RegExp(`${mark}-(\\d+)-end`))?.[1] ?? "";
  await expect.poll(read, { timeout: 15_000 }).not.toBe("");
  return read();
}

/** A real drag of the tab, answered as the shell does for a drop on the main window. */
async function dragTabToMain(torn: Page, tabId: string) {
  const box = (await tabOf(torn, tabId).first().boundingBox())!;
  // By the middle of its name: a browser tab's icon is a button of its own.
  await torn.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await torn.mouse.down();
  await torn.mouse.move(box.x + box.width / 2 + 30, box.y + box.height / 2 + 6, { steps: 4 });
  await expect.poll(async () => (await calls(torn, "window_drag_track")).length, { timeout: 5_000 }).toBeGreaterThan(0);
  await torn.evaluate(() => (window as unknown as { __endDrag: (o: unknown) => void }).__endDrag({ kind: "window", label: "main", x: 100, y: 100 }));
  await torn.mouse.up();
}

/** What the shell does with the torn window's request: it tells the main page. */
async function relay(main: Page, torn: Page) {
  await expect.poll(async () => (await calls(torn, "window_show_pane")).length, { timeout: 5_000 }).toBeGreaterThan(0);
  const sent = (await calls(torn, "window_show_pane")).at(-1)!;
  expect(sent).toMatchObject({ label: "main", adopt: true });
  await main.evaluate((d) => window.dispatchEvent(new CustomEvent("topics:show-pane", { detail: { paneId: d.pane, adopt: true, pane: d.data } })), sent);
}

for (const kind of KINDS) {
  for (const way of RETURNS) {
    test(`${kind}, back by ${way}`, async ({ context, request }) => {
      const s = subject(kind);
      let main = await openMain(context);
      if (kind === "board") await main.getByTestId("sidebar-board-generale").click();
      if (["terminal", "browser", "file", "project chat"].includes(kind)) await s.home(main).click();
      if (kind === "loose chat") await rowOf(main, LOOSE).click();
      await expect(s.home(main)).toBeAttached({ timeout: 15_000 });

      let pid = "";
      if (kind === "terminal") pid = await typedPid(main, request, "avanti");
      if (kind === "file") {
        await editor(main).click();
        await main.keyboard.press("ControlOrMeta+End");
        await main.keyboard.type("non salvata");
      }
      // The column of "before" is the settled one.
      await waitForLayoutSettled(main);
      const before = await column(main);

      await main.evaluate((id) => window.dispatchEvent(new CustomEvent("topics:tear-off", { detail: { paneIds: [id] }, cancelable: true })), s.paneId);
      const { page: torn, spaceId } = await openAsked(context, main);
      await expect(tabOf(torn, s.tornTab).first()).toBeAttached({ timeout: 15_000 });

      // While it is out: the row stays, says so, and a click brings its window forward.
      await expect(s.row(main)).toHaveCount(1);
      await expect(sidebar(main).locator("[data-elsewhere]")).toHaveCount(1, { timeout: 15_000 });
      await s.row(main).click();
      await expect.poll(async () => (await calls(main, "window_show_pane")).at(-1)).toMatchObject({ label: "space-1", adopt: false });
      await expect(s.home(main)).toHaveCount(0);

      // Another tab in front here, so that "in front" after the return means something.
      if (kind !== "loose chat") await rowOf(main, LOOSE).click();

      const asked = way === "button" || way === "menu" || way === "drag";
      if (asked) {
        if (way === "button") await torn.getByTestId("window-reattach").click({ timeout: 5_000 });
        if (way === "menu") {
          await chooseInTabSheet(torn, tabOf(torn, s.tornTab).first(), "Riporta nella finestra principale");
        }
        if (way === "drag") await dragTabToMain(torn, s.tornTab);
        await relay(main, torn);
        await expect.poll(async () => (await calls(torn, "window_close_self")).length, { timeout: 15_000 }).toBeGreaterThan(0);
        await closeAsked(main, torn, spaceId);
      } else if (way === "window closed") {
        await closeAsked(main, torn, spaceId);
      } else {
        // The app restarts and the window does not come back.
        const again = await openWindow(context, "main");
        await torn.close();
        await main.close();
        await goToApp(again);
        main = again;
      }

      // Back: one row, where it was, one tab, nothing marked as elsewhere.
      await expect(sidebar(main).locator("[data-elsewhere]")).toHaveCount(0, { timeout: 30_000 });
      // A file has a row only while it is out: at home its project lists it.
      const rows = kind === "file" ? 0 : 1;
      if (!asked) {
        // A window that just closes brings nothing to the front: go and look.
        await expect(s.row(main)).toHaveCount(rows, { timeout: 15_000 });
        await (kind === "file" ? rowOf(main, IN_PROJECT) : s.row(main)).click();
      }
      await expect(s.home(main)).toHaveCount(1, { timeout: 15_000 });
      if (asked && kind !== "project") await expect(s.home(main)).toHaveAttribute("data-active", "true", { timeout: 10_000 });
      if (kind === "project") await expect(main.getByTestId("project-window")).toBeVisible();
      await expectProjectTookBack(request, PROJECT, [chatId]);
      await expect(s.row(main)).toHaveCount(rows);
      await expect.poll(() => column(main)).toEqual(before);
      for (const id of [looseId, chatId]) {
        const topic = await (await request.get(`${E2E_BASE}/api/topics/${id}`)).json() as { archived?: boolean };
        expect(topic.archived ?? false).toBe(false);
      }
      if (kind === "file") {
        await s.home(main).click();
        await expect(editor(main)).toContainText("non salvata", { timeout: 15_000 });
      }
      if (kind === "terminal") {
        await s.home(main).click();
        expect(await typedPid(main, request, "ritorno")).toBe(pid);
      }
    });
  }
}
