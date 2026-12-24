/**
 * sidebar-project-folder.spec.ts: a project with merged folders of its own is a
 * folder in the sidebar. It lists its three projects (none with a chat), folds
 * with one click and remembers it, none of them sits on the first level, and a
 * project can be dragged out of it and back in.
 *
 * @covers TOPIC-FOLDER-01
 * @covers TOPIC-FOLDER-02
 */
import { test as base, expect, type Page } from "@playwright/test";
import { mkdirSync, writeFileSync } from "node:fs";
import { hermetic } from "./fixtures/hermetic";
import { resetPaneStore } from "./helpers/api-fixtures";
import { setPins } from "./helpers/pinned-calendar-tile";
import { canonicalTmpRoot, removeTmpDir } from "./helpers/file-project";
import { projectRow } from "./helpers/project-row";
import { E2E_BASE } from "./helpers/test-server";
import { videoAt } from "./video-evidence";

const test = base;
hermetic(test);
test.use({ video: videoAt("on", { width: 1360, height: 860 }), viewport: { width: 1360, height: 860 } });

const STAMP = Date.now();
const ROOT = `${canonicalTmpRoot()}/e2e-folder-${STAMP}`;
const FOLDER = "e2e-folder-box";
const KIDS = ["e2e-folder-alpha", "e2e-folder-beta", "e2e-folder-gamma"];
const rowIds: Record<string, string> = {};
const pathOf = (name: string) => `${ROOT}/${name}-dir`;

const exactly = (name: string) => new RegExp(`^${name}$`);
const member = (page: Page, name: string) => page.locator(`[data-folder-member="${name}"]`);
/** Every sidebar row of this name, wherever it sits: a second one would be on the first level. */
const anyRow = (page: Page, name: string) => page.getByTestId(`project-toggle-${name}`);

async function openSidebar(page: Page) {
  const section = page.getByRole("button", { name: /sezione Progetti/ });
  if ((await section.count()) > 0 && (await section.getAttribute("aria-expanded")) === "false") await section.click();
  await expect(projectRow(page, exactly(FOLDER))).toBeVisible({ timeout: 15_000 });
}

test.describe("Project folder in the sidebar", () => {
  test.beforeAll(async ({ request }) => {
    for (const name of [FOLDER, ...KIDS]) {
      // The directory is not called like the project: the folder must show the project's name.
      const path = pathOf(name);
      mkdirSync(path, { recursive: true });
      writeFileSync(`${path}/README.md`, `# ${name}\n`);
      const res = await request.post(`${E2E_BASE}/api/projects`, { data: { name, slug: `${name}-${STAMP}`, path } });
      expect(res.status(), await res.text()).toBe(201);
      rowIds[name] = ((await res.json()) as { id: string }).id;
    }
    for (const name of KIDS) {
      const res = await request.patch(`${E2E_BASE}/api/projects/${rowIds[name]}`, { data: { parentId: rowIds[FOLDER], mergeMode: "accorpa" } });
      expect(res.ok(), await res.text()).toBe(true);
    }
  });

  test.afterAll(async ({ request }) => {
    for (const name of [...KIDS, FOLDER]) await request.delete(`${E2E_BASE}/api/projects/${rowIds[name]}`).catch(() => {});
    removeTmpDir(ROOT);
  });

  test("TOPIC-FOLDER-01: lists its projects, folds, and remembers it", async ({ page }, testInfo) => {
    await resetPaneStore(page.request, []);
    await page.goto("/");
    await openSidebar(page);
    const chevron = page.getByTestId(`project-chevron-${FOLDER}`);
    for (const name of KIDS) await expect(projectRow(page, exactly(name))).toHaveCount(0);
    await chevron.click();
    for (const name of KIDS) {
      await expect(member(page, name).getByTestId(`project-toggle-${name}`)).toBeVisible();
      await expect(anyRow(page, name)).toHaveCount(1);
    }
    await page.screenshot({ path: testInfo.outputPath("folder-open.png") });
    await page.reload();
    await openSidebar(page);
    for (const name of KIDS) await expect(member(page, name)).toBeVisible();
    await chevron.click();
    for (const name of KIDS) await expect(projectRow(page, exactly(name))).toHaveCount(0);
    await page.screenshot({ path: testInfo.outputPath("folder-closed.png") });
  });

  test("TOPIC-FOLDER-02: a project is dragged out of the folder and back in", async ({ page }) => {
    const [name] = KIDS;
    await resetPaneStore(page.request, []);
    await page.goto("/");
    await openSidebar(page);
    const chevron = page.getByTestId(`project-chevron-${FOLDER}`);
    if ((await chevron.getAttribute("aria-expanded")) === "false") await chevron.click();
    await expect(member(page, name!)).toBeVisible();

    await projectRow(page, exactly(name!)).dragTo(page.getByTestId("sidebar-nav-row"));
    await expect(member(page, name!)).toHaveCount(0, { timeout: 15_000 });
    // Outside the folder the row is a first-level one: it reads as its directory.
    await expect(projectRow(page, exactly(`${name}-dir`))).toBeVisible();

    await projectRow(page, exactly(`${name}-dir`)).dragTo(projectRow(page, exactly(FOLDER)));
    await expect(member(page, name!)).toBeVisible({ timeout: 15_000 });
  });

  test("TOPIC-FOLDER-01: a pinned folder stays open across a reload", async ({ page }) => {
    const key = `project:${pathOf(FOLDER)}`;
    await resetPaneStore(page.request, []);
    await setPins(page, [key]);
    try {
      await page.goto("/");
      const tile = page.locator(`[data-pinned-tile="${key}"]`);
      const inside = page.locator(`[data-pinned-expansion="${key}"] [data-folder-member]`);
      await tile.click();
      await expect(inside).toHaveCount(KIDS.length, { timeout: 15_000 });
      await page.reload();
      await expect(inside).toHaveCount(KIDS.length, { timeout: 15_000 });
      await tile.click();
      await expect(inside).toHaveCount(0);
      await page.reload();
      await expect(tile).toBeVisible({ timeout: 15_000 });
      await expect(inside).toHaveCount(0);
    } finally {
      await setPins(page, []);
    }
  });
});
