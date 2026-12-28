/**
 * Where the board's toolbar is wider than the board, the columns, the grouping
 * and the deliveries are past its edge with nothing to say so. The arrow that
 * says it was a phone's alone (27/12). Below 1280 the bar now folds into a sheet
 * and fits, so the case here is the narrowest board that draws the whole row:
 * a project's board on a tablet lying down, at 1280, beside the project's files
 * and the sidebar dragged to its widest.
 *
 * @covers KANBAN-TOOLBAR-TOUCH-01
 */
import { expect, type Page } from "@playwright/test";
import { mkdirSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { test } from "./fixtures/chat.fixture";
import { hermetic } from "./fixtures/hermetic";
import { goToApp } from "./helpers";
import { SIDEBAR_MAX_W } from "../../client/src/lib/columnDrag";
import { createTopic, deleteTopic, resetPaneStore, resetProjectPanes, seedProjectPane } from "./helpers/api-fixtures";
import { canonicalTmpDir, removeTmpDir } from "./helpers/file-project";
import { projectRow } from "./helpers/project-row";
import { openAddMenuItem } from "./helpers/add-menu";

hermetic(test);
const WHOLE_ROW = { width: 1280, height: 800 };
const PROJECT = canonicalTmpDir("e2e-tablet-board");
let topicId = "";

test.beforeAll(async ({ request }) => {
  mkdirSync(PROJECT, { recursive: true });
  writeFileSync(join(PROJECT, "package.json"), JSON.stringify({ name: "e2e-tablet-board" }));
  topicId = (await createTopic(request, "Tablet board", { projectPath: PROJECT })).id;
});
test.beforeEach(async ({ page }) => {
  await resetPaneStore(page.request, []);
  await resetProjectPanes(page.request, PROJECT);
  await seedProjectPane(page.request, PROJECT);
});
test.afterAll(async ({ request }) => {
  if (topicId) await deleteTopic(request, topicId);
  removeTmpDir(PROJECT);
});

async function openBoard(page: Page) {
  await page.addInitScript((width) => {
    const settings = JSON.parse(localStorage.getItem("app-settings") ?? "{}") as Record<string, unknown>;
    localStorage.setItem("app-settings", JSON.stringify({ ...settings, sidebarWidth: width, sidebarCollapsed: false }));
  }, SIDEBAR_MAX_W);
  await goToApp(page);
  // The door a person uses: an event sent before the app listens is lost, and on WebKit that was one start in two.
  await projectRow(page, basename(PROJECT)).click();
  await expect(page.getByTestId("project-window")).toBeVisible({ timeout: 15_000 });
  await (await openAddMenuItem(page)).click();
  const toolbar = page.getByTestId("board-toolbar");
  await expect(toolbar).toBeVisible({ timeout: 15_000 });
  await expect.poll(() => toolbar.evaluate((el) => el.scrollWidth - el.clientWidth), { message: "the toolbar is wider than the board" }).toBeGreaterThan(40);
  return { toolbar, arrow: page.getByTestId("toolbar-overflow-affordance") };
}

test.describe("with a finger", () => {
  test.use({ hasTouch: true, isMobile: true, viewport: WHOLE_ROW });

  test("an arrow says the toolbar goes on, until its end", async ({ page }) => {
    const { toolbar, arrow } = await openBoard(page);
    await expect(arrow).toBeVisible();
    await toolbar.evaluate((el) => { el.scrollLeft = el.scrollWidth; });
    await expect(arrow).toBeHidden();
  });
});

test.describe("with a mouse", () => {
  test.use({ viewport: WHOLE_ROW });

  test("no arrow, as before", async ({ page }) => {
    const { arrow } = await openBoard(page);
    await expect(arrow).toBeHidden();
  });
});
