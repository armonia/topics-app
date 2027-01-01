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
import { createTopic, deleteTask, deleteTerminalSession, deleteTopic, resetPaneStore } from "./helpers/api-fixtures";
import { canonicalTmpRoot, removeTmpDir } from "./helpers/file-project";
import { goToApp } from "./helpers";
import { hermetic } from "./fixtures/hermetic";
import { E2E_BASE } from "./helpers/test-server";
import { openUserMenuLevel } from "./helpers/user-menu";
import { openAddMenuItem } from "./helpers/add-menu";
import { chooseOnBoard } from "./helpers/board-sheet";
import { createClaudeTerminal, postHook } from "./helpers/attention";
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

  // Photos of the menu open on the most-seen surfaces, at 1440 wide (read from the CI artefacts).
  test.describe("proof at 1440", () => {
    test.use({ viewport: { width: 1440, height: 900 } });
    const projectPath = `${canonicalTmpRoot()}/e2e-objproof-${Date.now()}`;
    const projectId = boardIdForPath(projectPath);
    const taskText = `Proof card ${Date.now()}`;
    let taskId = "";
    let terminalId = "";

    test.beforeAll(async ({ request }) => {
      mkdirSync(projectPath, { recursive: true });
      writeFileSync(`${projectPath}/package.json`, JSON.stringify({ name: "e2e-objproof" }));
      const created = await request.post(`${E2E_BASE}/api/boards/${projectId}/tasks`, { data: { text: taskText, status: "todo" } });
      expect(created.ok()).toBe(true);
      taskId = ((await created.json()) as { id: string }).id;
    });

    test.afterAll(async ({ request }) => {
      if (taskId) await deleteTask(request, projectId, taskId).catch(() => {});
      if (terminalId) await deleteTerminalSession(request, terminalId).catch(() => {});
      removeTmpDir(projectPath);
    });

    async function photo(page: Page, testInfo: import("@playwright/test").TestInfo, name: string): Promise<void> {
      const path = testInfo.outputPath(`${name}.png`);
      await page.screenshot({ path });
      await testInfo.attach(name, { path, contentType: "image/png" });
      await page.keyboard.press("Escape");
    }

    test("OBJ-04 top session row", async ({ page }, testInfo) => {
      await recordContextMenus(page);
      await page.route("**/api/usage/top-sessions", (route) => route.fulfill({
        json: {
          generatedAt: new Date().toISOString(),
          sessions: [{ id: "11111111-aaaa", title: "Landing page redesign", origin: "desktop", cwd: "/work/acme", model: "claude-opus-4", points24h: 1000, weekShare: 0.4, avgContext: 200_000, openMs: 5 * 3_600_000, shareOfProject: 0.3, dominatesProject: false, hog: false }],
        },
      }));
      await goToApp(page);
      await expect.poll(() => page.evaluate(() => {
        window.dispatchEvent(new CustomEvent("topics:open-utility", { detail: { type: "dashboard" } }));
        return document.querySelector('[data-testid="dashboard-pane"]') !== null;
      }), { timeout: 20_000 }).toBe(true);
      const row = page.getByTestId("top-session-row").first();
      await expect(row).toBeVisible({ timeout: 30_000 });
      await openObjectMenu(page, row, "top-session-menu");
      await photo(page, testInfo, "menu-top-session");
    });

    test("OBJ-05 board card row", async ({ page }, testInfo) => {
      await recordContextMenus(page);
      await goToApp(page);
      await (await openAddMenuItem(page, "new-tab-create-board")).click();
      await expect(page.getByTestId("kanban-board")).toBeVisible({ timeout: 15_000 });
      await chooseOnBoard(page, "board-view-table");
      const row = page.locator(`[data-testid="board-table-row"][data-task-id="${taskId}"]`);
      await expect(row).toBeVisible({ timeout: 20_000 });
      await openObjectMenu(page, row, "card-menu");
      await photo(page, testInfo, "menu-board-card");
    });

    test("OBJ-06 bell notification row", async ({ page, request }, testInfo) => {
      await recordContextMenus(page);
      const term = await createClaudeTerminal(request, "Claude Code", projectPath);
      terminalId = term.id;
      await postHook(request, "UserPromptSubmit", { session_id: term.claudeSessionId, cwd: term.cwd, prompt: "prepare the release" });
      await postHook(request, "PreToolUse", {
        session_id: term.claudeSessionId, cwd: term.cwd, tool_name: "mcp__topics__ask_user_question", tool_use_id: `toolu_ask_${term.id.slice(0, 6)}`,
        tool_input: { questions: [{ question: "Upload the new certificate?", options: [{ label: "Yes" }, { label: "No" }] }] },
      });
      await goToApp(page);
      await expect(page.getByTestId("inbox-button")).toBeVisible({ timeout: 20_000 });
      await page.getByTestId("inbox-button").click();
      const row = page.getByTestId("inbox-panel").getByTestId("inbox-waiting").locator("li").first();
      await expect(row).toBeVisible({ timeout: 20_000 });
      await openObjectMenu(page, row, "bell-row-menu");
      await photo(page, testInfo, "menu-bell-notification");
    });
  });
});
