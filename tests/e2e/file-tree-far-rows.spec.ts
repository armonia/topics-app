/**
 * A row of the file tree far from the view is its name and its place: the icon and the
 * commands of a hover come just before it is reached, and the tree stays as tall.
 *
 * @covers FEEDCOST-15
 */
import { mkdirSync, writeFileSync } from "fs";
import { join } from "path";
import { expect } from "@playwright/test";
import { test } from "./fixtures/file-explorer.fixture";
import { resetPaneStore } from "./helpers/api-fixtures";
import { seedFileProject, cleanupFileProject, type FileProject } from "./helpers/file-project";
import { hermetic } from "./fixtures/hermetic";

hermetic(test);

const FOLDERS = 300;

test.describe("a folder with hundreds of entries", () => {
  let project: FileProject | undefined;

  test.beforeAll(async ({ request }) => {
    project = await seedFileProject(request, "fe-far");
    for (let i = 0; i < FOLDERS; i++) mkdirSync(join(project.tmpDir, `folder-${String(i).padStart(3, "0")}`));
    writeFileSync(join(project.tmpDir, "zz-chosen.txt"), "chosen\n");
  });
  test.beforeEach(async ({ request }) => {
    if (project) await resetPaneStore(request, [project.topicId]);
  });
  test.afterAll(async ({ request }) => { await cleanupFileProject(request, project); });

  test("the rows far away are light, and whole when they are reached", async ({ page, fileExplorerPage }) => {
    await fileExplorerPage.gotoProject(project!.tmpDir, project!.topicName);
    const tree = page.locator('[data-testid="file-tree"]').first();
    const row = (i: number) => tree.locator(`[role="treeitem"][data-path$="folder-${String(i).padStart(3, "0")}"]`);
    await expect(row(0)).toBeVisible({ timeout: 10_000 });
    await expect(row(0).locator("button").first()).toBeAttached();

    const last = row(FOLDERS - 1);
    await expect(last).toHaveText(`folder-${FOLDERS - 1}`);
    await expect(last.locator("svg, button")).toHaveCount(0);
    const tall = await tree.evaluate((el) => el.scrollHeight);

    await last.scrollIntoViewIfNeeded();
    await expect(last).toBeInViewport();
    await expect(last.locator("button").first()).toBeAttached();
    await expect.poll(() => row(0).locator("svg, button").count()).toBe(0);
    expect(await tree.evaluate((el) => el.scrollHeight)).toBe(tall);

    // A click on a folder opens it, on a file selects it.
    const chosen = tree.locator('[role="treeitem"][data-path$="zz-chosen.txt"]');
    await chosen.click();
    await expect(chosen).toHaveAttribute("aria-selected", "true");
    await row(0).scrollIntoViewIfNeeded();
    await expect(row(0).locator("button").first()).toBeAttached();
    await expect(chosen.locator("svg, button"), "the selected row stays whole").not.toHaveCount(0);
  });
});
