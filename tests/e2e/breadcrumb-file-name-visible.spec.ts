/**
 * THE NAME OF AN OPEN FILE AND ITS FOLDERS ARE ALWAYS WITHIN REACH.
 *
 * The path has no row of its own (CHROME-UNDER-04). On a phone the title bar
 * says the name, cut when it must be, and one tap turns it into the whole path,
 * to read and to edit (TABSHEET-01). Wide, with the tabs
 * in a strip, the tab says the name and the folders stand on the bar.
 *
 * CRUMB-NAME-01  375px: deep file, one tap on the title says its whole path, the sheet its whole name
 * CRUMB-NAME-02  1520px: every folder on the bar, none truncated
 */
import { expect } from "@playwright/test";
import { mkdirSync, writeFileSync } from "fs";
import { join } from "path";
import { test } from "./fixtures/file-explorer.fixture";
import { resetPaneStore } from "./helpers/api-fixtures";
import { seedFileProject, cleanupFileProject, type FileProject } from "./helpers/file-project";
import { hermetic } from "./fixtures/hermetic";

hermetic(test);

const FOLDERS = ["alpha-service-layer", "beta-domain-models", "gamma-shared-utilities", "delta-integration-adapters"];
const FILE_NAME = "deeply-nested-configuration-file.ts";

let project: FileProject | undefined;

test.beforeEach(async ({ request }) => {
  project = await seedFileProject(request, "crumb-name");
  const dir = [project.tmpDir, ...FOLDERS].join("/");
  mkdirSync(dir, { recursive: true });
  writeFileSync(`${dir}/${FILE_NAME}`, "export const deep = true;\n");
  await resetPaneStore(request, [project.topicId]);
});

test.afterEach(async ({ request }) => {
  await cleanupFileProject(request, project);
  project = undefined;
});

/** A point on the scrim to the right of the 280px drawer. */
const vwRightEdge = (page: import("@playwright/test").Page) => page.viewportSize()!.width - 20;

/**
 * Opens the deep file from the tree, expanding one folder at a time. A click
 * that lands while the tree is still hydrating is swallowed, so each step
 * retries the click until the NEXT row exists instead of trusting the first.
 */
async function openDeepFile(fileExplorerPage: import("./fixtures/file-explorer.fixture").FileExplorerPage) {
  // A file row's accessible name carries its size ("name 26B"): match by pattern.
  const row = (name: string) => fileExplorerPage.fileTree.getByRole("treeitem", { name: new RegExp(`^${name.replace(/\./g, "\\.")}`) });
  const next = [...FOLDERS.slice(1), FILE_NAME];
  for (const [i, folder] of FOLDERS.entries()) {
    const node = row(folder);
    await expect(node).toBeVisible({ timeout: 15000 });
    const child = row(next[i]);
    await expect(async () => {
      if (!(await child.isVisible())) await node.click();
      await expect(child).toBeVisible({ timeout: 2000 });
    }).toPass({ timeout: 15000, intervals: [500, 1000, 2000] });
  }
  await row(FILE_NAME).click();
}

test.describe("Breadcrumb: file name always visible", () => {
  test.describe("phone", () => {
    test.use({ viewport: { width: 375, height: 812 } });

    test("CRUMB-NAME-01: one tap on the title says the whole path, and the sheet the whole name", async ({ fileExplorerPage, page }) => {
      test.info().annotations.push({ type: "spec", description: "FILE-01" });
      // On a phone the project opens on its chat and the tree sits behind the
      // "File" button of the rail, so `gotoProject` stops short of the tree.
      await fileExplorerPage.gotoProject(project!.tmpDir, project!.topicName).catch(() => {});
      await page.getByTestId("project-rail-button").and(page.getByLabel("File", { exact: true })).click();
      await openDeepFile(fileExplorerPage);
      // The tree is a drawer over the file: tap the dimmed area to read the file.
      await page.mouse.click(vwRightEdge(page), 400);

      const title = page.getByTestId("mobile-pane-title");
      await expect(title.getByTestId("mobile-pane-title-text")).toHaveText(FILE_NAME, { timeout: 10000 });
      // The path is written in one place: the title, and nowhere below it.
      await expect(page.locator('[data-testid="breadcrumb-nav"]:visible')).toHaveCount(0);
      await title.click();
      const field = page.getByTestId("tab-path-input");
      await expect(field).toBeFocused();
      await expect(field, "every folder and the name").toHaveValue([...FOLDERS, FILE_NAME].join("/"));
      await expect(field).toBeInViewport({ ratio: 1 });
      await page.keyboard.press("Escape");
      await expect(field).toHaveCount(0);

      // Held, a title that is cut is said whole.
      await title.click({ button: "right" });
      const name = page.getByTestId("tab-sheet-title");
      await expect(name).toHaveText(FILE_NAME);

      await expect(name).toBeInViewport({ ratio: 1 });
      const box = (await name.boundingBox())!;
      const vw = page.viewportSize()!.width;
      expect(box.x, "name starts inside the viewport").toBeGreaterThanOrEqual(0);
      expect(box.x + box.width, "name ends inside the viewport").toBeLessThanOrEqual(vw);
      // Whole, not ellipsised: the text is not clipped by its own box.
      expect(await name.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);

      await page.screenshot({ path: join(process.env.CRUMB_SHOT_DIR ?? test.info().outputDir, "breadcrumb-375.png") });
    });
  });

  test.describe("desktop", () => {
    // Room for four long folders beside the line and the column in words (LAYOUT-42 gives the tab its own first).
    test.use({ viewport: { width: 1520, height: 900 } });

    test("CRUMB-NAME-02: the full path shows, nothing truncated", async ({ fileExplorerPage, page }) => {
      test.info().annotations.push({ type: "spec", description: "FILE-01" });
      await fileExplorerPage.gotoProject(project!.tmpDir, project!.topicName);
      await openDeepFile(fileExplorerPage);

      const crumb = page.locator('[data-testid="breadcrumb-nav"]:visible');
      await expect(page.locator(".pane-chrome-bar").getByText(FILE_NAME, { exact: true }).first()).toBeVisible({ timeout: 10000 });
      await expect(crumb.getByTestId("breadcrumb-ellipsis")).toHaveCount(0);
      for (const folder of FOLDERS) {
        const seg = crumb.getByRole("button", { name: folder, exact: true });
        await expect(seg).toBeVisible();
        await expect(seg, `${folder} fully inside the viewport`).toBeInViewport({ ratio: 1 });
      }

      await page.screenshot({ path: join(process.env.CRUMB_SHOT_DIR ?? test.info().outputDir, "breadcrumb-1440.png") });
    });
  });
});
