/**
 * A restart opens again the last four windows used, and no more: each is a whole
 * app in memory. The tabs of the others are in the main window, with the text
 * typed in their files and not saved (WINDOW-04, WINDOW-08).
 *
 * @covers WINDOW-04, WINDOW-08
 */
import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { goToApp } from "./helpers";
import { createTopic, deleteTopic, resetPaneStore, seedProjectInnerPanes, seedProjectPane } from "./helpers/api-fixtures";
import { canonicalTmpDir, removeTmpDir } from "./helpers/file-project";
import { calls, openWindow, tabOf } from "./helpers/two-windows";
import { E2E_BASE } from "./helpers/test-server";
import { hermetic } from "./fixtures/hermetic";

hermetic(test);
test.use({ serviceWorkers: "block", locale: "it-IT", viewport: { width: 1440, height: 900 } });
test.describe.configure({ timeout: 120_000, retries: 0 });

const LIMIT = 4;
const ROOT = canonicalTmpDir("e2e-restart");
const SITE = join(ROOT, "sito-armonia");
const FILE = join(SITE, "appunti.txt");
const FILE_TAB = "file:7f3c1f8e-1111-4222-8333-444455556666";
const ON_DISK = "Prima riga\n";
const TYPED = "scritta e non salvata";
let topics: string[] = [];

test.beforeEach(() => {
  topics = [];
  mkdirSync(SITE, { recursive: true });
  writeFileSync(FILE, ON_DISK);
});
test.afterEach(async ({ request }) => {
  for (const id of topics) await deleteTopic(request, id);
});
test.afterAll(() => removeTmpDir(ROOT));

const inProject = (page: Page, id: string) => page.getByTestId("project-window").filter({ visible: true }).locator(`[data-pane-id="${id}"]`);
const editorOf = (page: Page) => page.getByTestId("file-pane").locator(".cm-content").filter({ visible: true });
const tearOff = (page: Page, id: string) =>
  page.evaluate((paneId) => window.dispatchEvent(new CustomEvent("topics:tear-off", { detail: { paneIds: [paneId] }, cancelable: true })), id);
/** The tabs the server knows in a torn-off group, by group. A tab can still name
 *  a group that is over: it is in the main window then (`resolvePaneSpace`). */
async function tornOff(request: APIRequestContext): Promise<Record<string, string>> {
  const { value } = await (await request.get(`${E2E_BASE}/api/ui-state/pane-store-v2`)).json() as
    { value: { panes: Record<string, { spaceId?: string }>; spaces?: Record<string, { deleted?: boolean }> } };
  const alive = (space: string) => !!value.spaces?.[space] && !value.spaces[space].deleted;
  return Object.fromEntries(Object.entries(value.panes).flatMap(([id, p]) => (p.spaceId?.startsWith("space:window-") && alive(p.spaceId) ? [[p.spaceId, id]] : [])));
}

for (const windows of [0, 4, 5, 9]) {
  test(`${windows} windows at the last stop: ${Math.min(windows, LIMIT)} open again, no tab is lost`, async ({ context, request }) => {
    const project = await createTopic(request, "Lavoro in sito", { projectPath: SITE });
    topics.push(project.id);
    const chats: string[] = [];
    for (let i = 1; i <= Math.max(windows - 1, 1); i++) chats.push((await createTopic(request, `Chat ${i}`)).id);
    topics.push(...chats);
    await resetPaneStore(request, chats);
    await seedProjectInnerPanes(request, SITE, [{ id: FILE_TAB, type: "file", title: "appunti.txt", filePath: FILE } as never], [project.id]);
    await seedProjectPane(request, SITE);

    const main = await openWindow(context, "main");
    await goToApp(main);
    // From the one used longest ago: the file, with its text.
    const used = windows === 0 ? [] : [FILE_TAB, ...chats];
    if (windows > 0) {
      await main.getByTestId("project-toggle-sito-armonia").click();
      await inProject(main, FILE_TAB).click();
      await expect(editorOf(main)).toHaveAttribute("contenteditable", "true", { timeout: 15_000 });
      await editorOf(main).click();
      await main.keyboard.press("ControlOrMeta+End");
      await main.keyboard.type(TYPED);
      await expect(editorOf(main)).toContainText(TYPED);
    }
    for (const [i, id] of used.entries()) {
      await tearOff(main, id);
      await expect.poll(async () => (await calls(main, "window_detach_space")).length).toBe(i + 1);
    }
    await expect.poll(async () => Object.values(await tornOff(request)).sort(), { timeout: 15_000 }).toEqual([...used].sort());
    const groupOf = Object.fromEntries(Object.entries(await tornOff(request)).map(([space, id]) => [id, space]));
    await main.close();

    const frames = Object.fromEntries(used.map((id, i) => [groupOf[id]!, { x: 10 * i, y: 20, w: 900, h: 700, used: 1_000 + i }]));
    const again = await openWindow(context, "main", frames);
    await goToApp(again);
    const back = used.slice(-LIMIT);
    const home = used.slice(0, -LIMIT);
    await expect.poll(async () => (await calls(again, "window_spaces_saved")).length, { timeout: 15_000 }).toBe(1);
    await expect.poll(async () => (await calls(again, "window_space_forget")).map((c) => c.space).sort(), { timeout: 15_000 })
      .toEqual(home.map((id) => groupOf[id]!).sort());
    await expect.poll(async () => (await calls(again, "window_detach_space")).map((c) => c.space).sort())
      .toEqual(back.map((id) => groupOf[id]!).sort());
    // Every tab is in one place: its window, or here.
    await expect.poll(async () => Object.values(await tornOff(request)).sort(), { timeout: 15_000 }).toEqual([...back].sort());
    for (const id of chats) await expect(tabOf(again, id)).toHaveCount(back.includes(id) ? 0 : 1, { timeout: 15_000 });

    if (windows > 0) {
      let shown = again;
      if (back.includes(FILE_TAB)) {
        shown = await openWindow(context, "space-1");
        await shown.goto(`/?space=${encodeURIComponent(groupOf[FILE_TAB]!)}`);
      } else {
        await inProject(again, FILE_TAB).click({ timeout: 15_000 });
      }
      await expect(editorOf(shown)).toContainText(TYPED, { timeout: 15_000 });
      expect(readFileSync(FILE, "utf8")).toBe(ON_DISK);
    }
  });
}
