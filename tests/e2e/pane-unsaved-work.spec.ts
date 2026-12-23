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
 * @covers LEAK-02
 */
import { mkdirSync, writeFileSync } from "fs";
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
/** Uploaded by the CI as `visual-proof-shots-<shard>`, for the design-system gate. */
const SHOTS = "test-results/visual-proof";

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
  const tab = page.getByTestId(`pane-tab-${p.paneId}`);
  if (await tab.count()) await tab.click();
  else await openProjectFromSidebar(page, new RegExp(p.name));
  await expect(shell(page, p)).toHaveAttribute("data-pane-visible", "1", { timeout: 15_000 });
}

test("a file typed in and not saved is still there after opening more projects than the cap keeps", async ({ page, browserName }) => {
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

  if (browserName !== "chromium") return;
  for (const width of [375, 768, 1440, 3440]) {
    await page.setViewportSize({ width, height: 900 });
    await expect(page.locator(".cm-content:visible").first()).toContainText(TYPED);
    await page.screenshot({ path: `${SHOTS}/pane-unsaved-work-${width}.png` });
  }
});
