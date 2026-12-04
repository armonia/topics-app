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

  test("a plain card stays, a far-scheduled and a blocked one fold into an expandable row", async ({ page, request }) => {
    const seed = async (text: string, extra: Record<string, unknown> = {}): Promise<string> => {
      const res = await request.post(`${E2E_BASE}/api/boards/${PROJECT_ID}/tasks`, { data: { text, status: "todo", ...extra } });
      expect(res.ok()).toBe(true);
      const { id } = (await res.json()) as { id: string };
      createdTasks.push(`${PROJECT_ID}:${id}`);
      return id;
    };
    const plain = await seed("Defer plain");
    const scheduled = await seed("Defer scheduled");
    const patch = await request.patch(`${E2E_BASE}/api/boards/${PROJECT_ID}/tasks/${scheduled}`, {
      data: { scheduled: { by: "e2e", at: new Date(Date.now() + 30 * 86_400_000).toISOString() } },
    });
    expect(patch.ok()).toBe(true);
    const blocked = await seed("Defer blocked", { blockedByTaskId: plain });

    await page.goto("/");
    await openProjectBoard(page);

    const body = page.getByTestId("kanban-column-body-todo");
    await expect(body.locator(`[data-task-card="${plain}"]`)).toBeVisible({ timeout: 20_000 });
    await expect(page.locator(`[data-task-card="${scheduled}"]`)).toHaveCount(0);
    await expect(page.locator(`[data-task-card="${blocked}"]`)).toHaveCount(0);

    const toggle = page.getByTestId("kanban-column-later-toggle-todo");
    await expect(toggle).toContainText("2");
    await toggle.getByRole("button").click();
    await expect(page.locator(`[data-task-card="${scheduled}"]`)).toBeVisible();
    await expect(page.locator(`[data-task-card="${blocked}"]`)).toBeVisible();

    // Folding off: the cards come back and one quiet row keeps the way back to folding.
    await page.getByTestId("kanban-column-later-horizon-todo").click();
    await page.getByRole("option", { name: /Non raccogliere|Never fold/ }).click();
    await expect(body.locator(`[data-task-card="${scheduled}"]`)).toBeVisible();
    await page.getByTestId("kanban-column-later-resume-todo").getByRole("button").click();
    await expect(page.locator(`[data-task-card="${scheduled}"]`)).toHaveCount(0);
    await expect(page.getByTestId("kanban-column-later-toggle-todo")).toContainText("2");
  });
});
