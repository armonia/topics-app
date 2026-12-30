/**
 * Where the board's toolbar was wider than the board, the grouping and the
 * deliveries were past its edge, and an arrow said so under a finger (27/12). The
 * bar now folds by itself (CHROME-UNDER-04): the case here is the narrowest one,
 * a project's board at 1280, beside the project's files and the sidebar dragged
 * to its widest.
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
import { openBoardSheet } from "./helpers/board-sheet";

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
  return toolbar;
}

for (const pointer of ["finger", "mouse"] as const) {
  test.describe(`with a ${pointer}`, () => {
    test.use({ viewport: WHOLE_ROW, ...(pointer === "finger" ? { hasTouch: true, isMobile: true } : {}) });

    test("no command is past the edge, and one press shows the rest", async ({ page }) => {
      test.info().annotations.push({ type: "spec", description: "KANBAN-TOOLBAR-TOUCH-01" });
      const toolbar = await openBoard(page);
      const past = () => toolbar.evaluate((el) => Array.from(el.querySelectorAll("button, input")).map((c) => c.getBoundingClientRect())
        .filter((r) => r.width > 0 && r.right > innerWidth).length + Math.max(0, el.scrollWidth - el.clientWidth));
      await expect.poll(past, { message: "past the edge" }).toBe(0);
      await expect(page.getByTestId("toolbar-overflow-affordance")).toHaveCount(0);
      await openBoardSheet(page);
      for (const id of ["board-group-by", "delivery-badge"]) await expect(page.getByTestId(id), id).toBeVisible();
    });
  });
}
