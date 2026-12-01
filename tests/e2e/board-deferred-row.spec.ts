/**
 * board-deferred-row.spec.ts - cards that cannot move yet fold into one row.
 *
 * Three cards in one column: an open blocker and two cards waiting on it. The
 * column shows the blocker alone and a «2 later» row that expands in place.
 *
 * @covers BOARD-DEFER-01
 */
import { test } from "./fixtures/layout.fixture";
import { projectRow } from "./helpers/project-row";
import { expect, type Page } from "@playwright/test";
import { createTopic, deleteTopic, resetPaneStore, resetProjectPanes, seedProjectPane, deleteTask } from "./helpers/api-fixtures";
import { mkdirSync, writeFileSync } from "fs";
import { canonicalTmpDir, removeTmpDir } from "./helpers/file-project";
import { E2E_BASE } from "./helpers/test-server";
import { hermetic } from "./fixtures/hermetic";
import { projectIdForPath as boardIdForPath } from "../../shared/board";

hermetic(test);

const PROJECT_PATH = canonicalTmpDir("e2e-deferrow");
const PROJECT_ID = boardIdForPath(PROJECT_PATH);

let projectTopicId: string | null = null;
const createdTasks: string[] = [];

async function openProjectBoard(page: Page) {
  const projectsSection = page.getByRole("button", { name: /sezione Progetti/ });
  if ((await projectsSection.count()) > 0) {
    if ((await projectsSection.getAttribute("aria-expanded")) === "false") await projectsSection.click();
  }
  const btn = projectRow(page, /e2e-deferrow/);
  await expect(btn).toBeVisible({ timeout: 10000 });
  await btn.click();
  await expect(page.getByTestId("project-window")).toBeVisible({ timeout: 10000 });
  const triggers = page.getByTestId("pane-add-menu-trigger");
  const count = await triggers.count();
  const item = page.getByTestId("pane-add-menu-kanban");
  let opened = false;
  for (let i = count - 1; i >= 0; i--) {
    const t = triggers.nth(i);
    if (!(await t.isVisible().catch(() => false))) continue;
    if (!(await t.click({ timeout: 3000 }).then(() => true, () => false))) continue;
    if (await item.waitFor({ state: "visible", timeout: 2000 }).then(() => true, () => false)) { opened = true; break; }
    await page.keyboard.press("Escape");
  }
  if (!opened) throw new Error("no + menu with a Board (kanban) entry found");
  await item.click();
  await expect(page.getByTestId("kanban-board")).toBeVisible({ timeout: 10000 });
}

test.describe("Board: the deferred row", () => {
  test.describe.configure({ timeout: 90_000 });
  test.use({ viewport: { width: 1600, height: 900 } });

  test.beforeAll(async ({ request }) => {
    mkdirSync(PROJECT_PATH, { recursive: true });
    writeFileSync(`${PROJECT_PATH}/package.json`, JSON.stringify({ name: "e2e-deferrow" }, null, 2));
    projectTopicId = (await createTopic(request, "E2E-DeferRow", { projectPath: PROJECT_PATH })).id;
  });

  test.afterAll(async ({ request }) => {
    for (const key of [...createdTasks].reverse()) {
      const [pid, tid] = key.split(":");
      await deleteTask(request, pid, tid);
    }
    if (projectTopicId) await deleteTopic(request, projectTopicId);
    removeTmpDir(PROJECT_PATH);
  });

  test.beforeEach(async ({ page }) => {
    await resetPaneStore(page.request, []);
    await resetProjectPanes(page.request, PROJECT_PATH);
    await seedProjectPane(page.request, PROJECT_PATH);
  });

  test("one card in the column, the other two fold into an expandable row", async ({ page, request }) => {
    const seed = async (text: string, blockedByTaskId?: string): Promise<string> => {
      const res = await request.post(`${E2E_BASE}/api/boards/${PROJECT_ID}/tasks`, {
        data: { text, status: "todo", ...(blockedByTaskId ? { blockedByTaskId } : {}) },
      });
      expect(res.ok()).toBe(true);
      const { id } = (await res.json()) as { id: string };
      createdTasks.push(`${PROJECT_ID}:${id}`);
      return id;
    };
    const blocker = await seed("Defer blocker");
    const waitingA = await seed("Defer waiting A", blocker);
    const waitingB = await seed("Defer waiting B", blocker);

    await page.goto("/");
    await openProjectBoard(page);

    const body = page.getByTestId("kanban-column-body-todo");
    await expect(body.locator(`[data-task-card="${blocker}"]`)).toBeVisible({ timeout: 20_000 });
    await expect(page.locator(`[data-task-card="${waitingA}"]`)).toHaveCount(0);
    await expect(page.locator(`[data-task-card="${waitingB}"]`)).toHaveCount(0);

    const toggle = page.getByTestId("kanban-column-later-toggle-todo");
    await expect(toggle).toContainText("2");
    await toggle.getByRole("button").click();
    await expect(page.locator(`[data-task-card="${waitingA}"]`)).toBeVisible();
    await expect(page.locator(`[data-task-card="${waitingB}"]`)).toBeVisible();
  });
});
