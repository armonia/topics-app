/**
 * A project with a file typed in and not saved is never unmounted by the cap on
 * hidden projects: that text exists only in the editor, and it used to vanish
 * without a word once enough other projects had been opened.
 *
 * The cap keeps three hidden projects. Six are visited: the SECOND one has to
 * go, which proves the cap did its work, and the first has to be there with its
 * text. Attachments, edits, replies and recordings go through the same hold
 * (`state/pane/residency/heldProjects.test.ts`).
 *
 * @covers LEAK-02, WINDOW-08
 */
import { mkdirSync, readFileSync, writeFileSync } from "fs";
import { expect, test, type Page } from "@playwright/test";
import { createTopic, deleteTopic, seedPaneStore, seedProjectInnerChats, seedProjectPane } from "./helpers/api-fixtures";
import { canonicalTmpDir, removeTmpDir } from "./helpers/file-project";
import { openProjectFromSidebar, projectWindow } from "./helpers/project-window";
import { goToApp } from "./helpers";
import { E2E_BASE } from "./helpers/test-server";
import { hermetic } from "./fixtures/hermetic";

hermetic(test);
test.describe.configure({ timeout: 120_000 });

/** One on screen, one more than the hidden cap of three, plus the one with the text. */
const PROJECTS = 6;
/** `MIN_DWELL_MS` (4 s) and `EVICT_DELAY_MS` (1.5 s) on a real clock, with room to spare. */
const EVICTED_WITHIN_MS = 20_000;
const TYPED = "UNSAVED-TEXT";

interface Project { name: string; dir: string; paneId: string; topicId: string }
const projects: Project[] = [];

test.beforeAll(async ({ request }) => {
  const stamp = Date.now();
  projects.length = 0;
  for (let p = 1; p <= PROJECTS; p++) {
    const name = `unsaved-proj${p}`;
    const dir = canonicalTmpDir(`${name}-`);
    mkdirSync(dir, { recursive: true });
    writeFileSync(`${dir}/notes.txt`, "first line\n");
    const topic = await createTopic(request, `Unsaved ${p} ${stamp}`, { projectPath: dir });
    projects.push({ name, dir, paneId: "", topicId: topic.id });
  }
});

test.afterAll(async ({ request }) => {
  for (const p of projects) {
    await deleteTopic(request, p.topicId).catch(() => {});
    removeTmpDir(p.dir);
  }
});

test.beforeEach(async ({ request }) => {
  await seedPaneStore(request, () => ({
    panes: {},
    groups: { "group:default": { id: "group:default", paneIds: [], splitRatio: 1, splitAxis: "horizontal" } },
    projects: {},
    groupOrder: ["group:default"],
    closedStack: [],
  }));
  await request.put(`${E2E_BASE}/api/ui-state/panels`, { data: { openPanels: [] } });
  for (const p of projects) {
    await seedProjectInnerChats(request, p.dir, [p.topicId]);
    p.paneId = await seedProjectPane(request, p.dir);
  }
});

const shell = (page: Page, p: Project) => page.locator(`[data-pane-shell="${p.paneId}"]`);

async function show(page: Page, p: Project): Promise<void> {
  // Already in front: a click on its tab would open the list of the other projects, over the files (LAYOUT-TITLE-02).
  // Asked once the page shows a project: its tab is drawn a moment before, and by then the click lands on the one in front.
  await expect(page.locator('[data-pane-shell][data-pane-visible="1"]').first()).toBeAttached({ timeout: 15_000 });
  if (await page.locator(`[data-pane-shell="${p.paneId}"][data-pane-visible="1"]`).count()) return;
  const tab = page.getByTestId(`pane-tab-${p.paneId}`);
  if (await tab.count()) await tab.click();
  else await openProjectFromSidebar(page, new RegExp(p.name));
  await expect(shell(page, p)).toHaveAttribute("data-pane-visible", "1", { timeout: 15_000 });
}

test("a file typed in and not saved is still there after opening more projects than the cap keeps", async ({ page }) => {
  const [first, second, ...others] = projects as [Project, Project, ...Project[]];
  const editor = projectWindow(page).locator(".cm-content:visible").first();
  await goToApp(page);

  await show(page, first);
  await projectWindow(page).getByRole("treeitem", { name: /notes\.txt/ }).dblclick();
  await expect(editor).toContainText("first line");
  await editor.click();
  await page.keyboard.type(TYPED);
  await expect(editor).toContainText(TYPED);

  for (const p of [second, ...others]) await show(page, p);
  await expect(shell(page, second), "the cap unmounts the oldest project with nothing to lose").toHaveCount(0, { timeout: EVICTED_WITHIN_MS });

  await show(page, first);
  await expect(editor).toContainText(TYPED);
});

test("the text held by the cap is the one kept on the device, and a save lets the project go", async ({ page }) => {
  const [first, second, ...others] = projects as [Project, Project, ...Project[]];
  const editor = projectWindow(page).locator(".cm-content:visible").first();
  const kept = () => page.evaluate(() => Object.entries({ ...localStorage }).filter(([k]) => k.startsWith("unsaved-text:")).map(([, v]) => (JSON.parse(v) as { text: string }).text));
  await goToApp(page);
  await show(page, first);
  await projectWindow(page).getByRole("treeitem", { name: /notes\.txt/ }).dblclick();
  await expect(editor).toContainText("first line");
  await editor.click();
  await page.keyboard.type(TYPED);
  await expect.poll(async () => (await kept()).join()).toContain(TYPED);

  for (const p of [second, ...others]) await show(page, p);
  await expect(shell(page, second)).toHaveCount(0, { timeout: EVICTED_WITHIN_MS });
  await expect(shell(page, first), "text not saved holds its project").toHaveCount(1);
  expect(await kept(), "one copy, still its editor's").toHaveLength(1);

  await show(page, first);
  await editor.click();
  await page.keyboard.press("ControlOrMeta+s");
  await expect.poll(() => readFileSync(`${first.dir}/notes.txt`, "utf8")).toContain(TYPED);
  await expect.poll(kept).toEqual([]);
  for (const p of [second, ...others]) await show(page, p);
  await expect(shell(page, first), "saved, it goes like any other").toHaveCount(0, { timeout: EVICTED_WITHIN_MS });
});
