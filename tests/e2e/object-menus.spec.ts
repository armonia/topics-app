/**
 * EVERY OBJECT ANSWERS THE RIGHT-CLICK (CTXMENU-02), one surface per family.
 *
 * The rail in `client/src/lib/contextMenuSurfaces.test.ts` proves on the
 * source that every object spreads the shared object menu; this file proves
 * the menu is real in the app, on one surface of each family:
 *
 *  - SIDEBAR: a utility row of the column (moved by `transform`, so the menu
 *    must be portalled to escape it);
 *  - CHAT: the strip that names the task of a task's session;
 *  - SETTINGS: a machine row of the devices level, inside the user menu (a popover: opening the
 *    row's menu must not close the menu it lives in).
 *
 * Each test right-clicks, checks the `contextmenu` was taken from the system
 * (`defaultPrevented`), that one menu of ours opened inside the viewport, and
 * USES an item, asserting what the item does, not that it exists.
 *
 * @covers CTXMENU-02
 */
import { test, expect, type Locator, type Page } from "@playwright/test";
import { mkdirSync, writeFileSync } from "fs";
import { createTopic, deleteTask, deleteTopic, resetPaneStore } from "./helpers/api-fixtures";
import { canonicalTmpRoot, removeTmpDir } from "./helpers/file-project";
import { goToApp } from "./helpers";
import { hermetic } from "./fixtures/hermetic";
import { E2E_BASE } from "./helpers/test-server";
import { openUserMenuLevel } from "./helpers/user-menu";
import { projectIdForPath as boardIdForPath } from "../../shared/board";

hermetic(test);

declare global {
  interface Window {
    __objCtx?: boolean[];
  }
}

/** The `defaultPrevented` of every trusted `contextmenu`, read after all listeners ran. */
async function recordContextMenus(page: Page): Promise<void> {
  await page.addInitScript(() => {
    window.__objCtx = [];
    window.addEventListener("contextmenu", (e) => {
      if (e.isTrusted) setTimeout(() => window.__objCtx!.push(e.defaultPrevented), 0);
    }, true);
  });
}

async function takeContextMenus(page: Page): Promise<boolean[]> {
  return page.evaluate(async () => {
    await new Promise((r) => setTimeout(r, 0));
    const seen = window.__objCtx ?? [];
    window.__objCtx = [];
    return seen;
  });
}

/** Right-click `target`, expect exactly our menu `testId` (beside `menusAround` hosts), inside the viewport. */
async function openObjectMenu(page: Page, target: Locator, testId: string, menusAround = 0): Promise<Locator> {
  await takeContextMenus(page);
  await target.click({ button: "right" });
  const menu = page.getByTestId(testId);
  await expect(menu).toBeVisible();
  await expect(menu).toHaveAttribute("role", "menu");
  await expect(menu).toHaveCount(1);
  // Ours, plus the popovers the object lives in (the user menu holding a device row).
  await expect(page.getByRole("menu").filter({ has: page.getByRole("menuitem") })).toHaveCount(1 + menusAround);
  expect(await takeContextMenus(page), "the system menu was not asked for").toEqual([true]);
  const vp = page.viewportSize()!;
  const box = (await menu.boundingBox())!;
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.y).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(vp.width);
  expect(box.y + box.height).toBeLessThanOrEqual(vp.height);
  return menu;
}

test.describe("Object menus (CTXMENU-02)", () => {
  test.describe.configure({ timeout: 90_000 });

  test("OBJ-01 sidebar: a utility row's menu closes its tab", async ({ page }) => {
    await recordContextMenus(page);
    await resetPaneStore(page.request, []);
    await goToApp(page);
    // The dashboard as an open utility tab: its row appears in the column.
    await expect.poll(() => page.evaluate(() => {
      window.dispatchEvent(new CustomEvent("topics:open-utility", { detail: { type: "dashboard" } }));
      return document.querySelector('[data-testid="dashboard-pane"]') !== null;
    }), { timeout: 20_000 }).toBe(true);
    const row = page.getByTestId("sidebar-utility-dashboard");
    await expect(row).toBeVisible();

    // The column's own row menu (TABPOS-05): an open tab offers Close first.
    const menu = page.getByRole("menu");
    await row.click({ button: "right" });
    await expect(menu).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(menu).toHaveCount(0);
    await expect(page.getByTestId("dashboard-pane")).toBeVisible();

    await row.click({ button: "right" });
    await menu.getByRole("menuitem").first().click();
    await expect(menu).toHaveCount(0);
    await expect(page.getByTestId("dashboard-pane")).toHaveCount(0);
  });

  test.describe("chat", () => {
    const projectPath = `${canonicalTmpRoot()}/e2e-objmenu-${Date.now()}`;
    const projectId = boardIdForPath(projectPath);
    const taskText = `Object menu task ${Date.now()}`;
    let projectTopicId = "";
    let sessionTopicId = "";
    let taskId = "";

    test.beforeAll(async ({ request }) => {
      mkdirSync(projectPath, { recursive: true });
      writeFileSync(`${projectPath}/package.json`, JSON.stringify({ name: "e2e-objmenu" }));
      projectTopicId = (await createTopic(request, "E2E-ObjMenu", { projectPath })).id;
      sessionTopicId = (await createTopic(request, taskText)).id;
      const created = await request.post(`${E2E_BASE}/api/boards/${projectId}/tasks`, { data: { text: taskText } });
      expect(created.ok()).toBe(true);
      taskId = ((await created.json()) as { id: string }).id;
      const bound = await request.post(`${E2E_BASE}/api/test/tasks/${taskId}/bind-topic`, { data: { topicId: sessionTopicId, dispatchState: "working" } });
      expect(bound.ok()).toBe(true);
    });

    test.afterAll(async ({ request }) => {
      if (taskId) await deleteTask(request, projectId, taskId).catch(() => {});
      for (const id of [sessionTopicId, projectTopicId]) if (id) await deleteTopic(request, id).catch(() => {});
      removeTmpDir(projectPath);
    });

    test("OBJ-02 chat: the task strip's menu opens the task", async ({ page }) => {
      await recordContextMenus(page);
      await resetPaneStore(page.request, [sessionTopicId]);
      await goToApp(page);
      const strip = page.getByTestId("chat-task-card-strip");
      await expect(strip).toBeVisible({ timeout: 20_000 });
      await expect(strip).toContainText(taskText);

      await openObjectMenu(page, strip, "chat-task-card-strip-menu");
      await page.getByTestId("chat-task-card-strip-menu-open").click();
      const drawer = page.getByTestId("task-detail-drawer");
      await expect(drawer).toBeVisible({ timeout: 15_000 });
      await expect(drawer).toContainText(taskText);
    });
  });

  test("OBJ-03 settings: a machine row's menu shows its checks, inside the user menu", async ({ page }) => {
    await recordContextMenus(page);
    await goToApp(page);
    const level = await openUserMenuLevel(page, "devices");
    // This computer: the one device a hermetic bench always has.
    const row = level.getByTestId("device-row").first();
    await expect(row).toBeVisible({ timeout: 10_000 });
    await expect(level.getByTestId("machine-security-checks")).toHaveCount(0);

    await openObjectMenu(page, row, "machine-row-menu", 1);
    await page.getByTestId("machine-row-menu-checks").click();
    await expect(page.getByTestId("machine-row-menu")).toHaveCount(0);
    // The user menu that holds the row is still open, and the row unfolded its checks.
    await expect(level).toBeVisible();
    await expect(level.getByTestId("machine-security-checks")).toBeVisible();
  });
});
