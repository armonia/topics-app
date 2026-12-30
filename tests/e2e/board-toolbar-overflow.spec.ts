/**
 * board-toolbar-overflow.spec.ts - the board's commands never run past an edge.
 *
 * They stand on the title bar (CHROME-UNDER-04). The row does not scroll
 * sideways at any width: what does not fit is behind one button.
 */
import { test } from "./fixtures/layout.fixture";
import { projectRow } from "./helpers/project-row";
import { expect, type Page } from "@playwright/test";
import { createTopic, deleteTopic, resetPaneStore, resetProjectPanes, seedProjectPane } from "./helpers/api-fixtures";
import { mkdirSync, writeFileSync } from "fs";
import { hermetic } from "./fixtures/hermetic";
import { canonicalTmpDir, removeTmpDir } from "./helpers/file-project";
import { openAddMenuItem } from "./helpers/add-menu";

hermetic(test);

const PROJECT_PATH = canonicalTmpDir("e2e-toolbar-overflow");

let projectTopicId: string | null = null;

async function openTestProject(page: Page) {
  const projectsSection = page.getByRole("button", { name: /sezione Progetti/ });
  if ((await projectsSection.count()) > 0) {
    const expanded = await projectsSection.getAttribute("aria-expanded");
    if (expanded === "false") await projectsSection.click();
  }
  const btn = projectRow(page, /e2e-toolbar-overflow/);
  await expect(btn).toBeVisible({ timeout: 10000 });
  await btn.click();
  await expect(page.getByTestId("project-window")).toBeVisible({ timeout: 10000 });
}

async function openProjectBoard(page: Page) {
  await openTestProject(page);
  const item = await openAddMenuItem(page);
  await item.click();
  await expect(page.getByTestId("kanban-board")).toBeVisible({ timeout: 10000 });
}

/** The buttons and fields of the bar that end past the window, and whether the row could scroll. */
async function pastTheEdge(page: Page) {
  return page.locator(".pane-chrome-bar").first().evaluate((bar) => ({
    cut: Array.from(bar.querySelectorAll("button, input")).map((el) => el.getBoundingClientRect()).filter((r) => r.width > 0 && r.right > innerWidth + 1).length,
    scrolls: Array.from(bar.querySelectorAll('[data-testid="title-page-commands"], [data-testid="title-page-commands"] *'))
      .filter((el) => el.scrollWidth > el.clientWidth + 1 && /auto|scroll/.test(getComputedStyle(el).overflowX)).length,
  }));
}

test.describe("Kanban board commands: nothing past the edge", () => {
  test.describe.configure({ timeout: 60_000 });

  test.beforeAll(async ({ request }) => {
    mkdirSync(PROJECT_PATH, { recursive: true });
    writeFileSync(`${PROJECT_PATH}/package.json`, JSON.stringify({ name: "e2e-toolbar-overflow" }, null, 2));
    const topic = await createTopic(request, "E2E-ToolbarOverflow", { projectPath: PROJECT_PATH });
    projectTopicId = topic.id;
  });

  test.afterAll(async ({ request }) => {
    if (projectTopicId) await deleteTopic(request, projectTopicId);
    removeTmpDir(PROJECT_PATH);
  });

  test.beforeEach(async ({ page }) => {
    await resetPaneStore(page.request, []);
    await resetProjectPanes(page.request, PROJECT_PATH);
    await seedProjectPane(page.request, PROJECT_PATH);
  });

  for (const width of [390, 834, 1280]) {
    test(`TOOLBAR-OVERFLOW-01: at ${width}px no command is past the edge and the row does not scroll`, async ({ page }) => {
      test.info().annotations.push({ type: "spec", description: "KANBAN-47" });
      test.info().annotations.push({ type: "spec", description: "KANBAN-PHONE-SHEET-01" });
      await page.setViewportSize({ width: 1280, height: 900 });
      await page.goto("/");
      await openProjectBoard(page);
      await page.setViewportSize({ width, height: 844 });
      await expect(page.getByTestId("board-filters-open")).toBeVisible();
      await expect.poll(() => pastTheEdge(page)).toEqual({ cut: 0, scrolls: 0 });
    });
  }

  // One scroll bar, and it is there. From 768 px it is the ::-webkit-scrollbar
  // one, the only that can start below the still head of the column; with the
  // standard property set too, both engines would drop it.
  test("COLUMN-SCROLLBAR-01: la colonna tiene UNA sola barra, e si vede", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.goto("/");
    await openProjectBoard(page);
    const body = page.getByTestId("kanban-board").locator('[data-testid^="kanban-column-body-"]').first();
    await expect(body).toBeVisible({ timeout: 10000 });
    const m = await body.evaluate((el) => ({ width: getComputedStyle(el).scrollbarWidth, webkit: parseFloat(getComputedStyle(el, "::-webkit-scrollbar").width) }));
    expect(m.width, "la proprieta' standard spegnerebbe l'altra").toBe("auto");
    expect(m.webkit, "la barra della colonna esiste").toBeGreaterThan(0);
  });
});
