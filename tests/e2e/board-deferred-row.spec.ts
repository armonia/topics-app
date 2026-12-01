/**
 * board-deferred-row.spec.ts - cards that cannot move yet fold into one row.
 *
 * Three cards in one column: an open blocker and two cards waiting on it. The
 * column shows the blocker alone and a «2 later» row that expands in place.
 *
 * @covers BOARD-DEFER-01
 */
import { expect, test } from "@playwright/test";
import { hermetic } from "./fixtures/hermetic";
import { deleteTask, resetPaneStore } from "./helpers/api-fixtures";
import { E2E_BASE } from "./helpers/test-server";

hermetic(test);

const BOARD_ID = "deferrow-e2e001";

test.describe("Board: the deferred row", () => {
  test.use({ viewport: { width: 1600, height: 900 } });

  test("one card in the column, the other two fold into an expandable row", async ({ page }) => {
    const stamp = Date.now();
    const ids: string[] = [];
    const seed = async (text: string, blockedByTaskId?: string): Promise<string> => {
      const res = await page.request.post(`${E2E_BASE}/api/boards/${BOARD_ID}/tasks`, {
        data: { text, status: "todo", ...(blockedByTaskId ? { blockedByTaskId } : {}) },
      });
      expect(res.ok()).toBe(true);
      const { id } = (await res.json()) as { id: string };
      ids.push(id);
      return id;
    };
    try {
      const blocker = await seed(`Defer blocker ${stamp}`);
      const waitingA = await seed(`Defer waiting A ${stamp}`, blocker);
      const waitingB = await seed(`Defer waiting B ${stamp}`, blocker);
      await resetPaneStore(page.request, ["__board__"]);
      await page.goto("/");
      await page.waitForSelector('[aria-label="Topics sidebar"]', { state: "visible", timeout: 20_000 });
      await page.locator('[data-pane-id="__board__"]').first().click();

      const body = page.getByTestId("kanban-column-body-todo");
      await expect(body.locator(`[data-task-card="${blocker}"]`)).toBeVisible({ timeout: 20_000 });
      await expect(page.locator(`[data-task-card="${waitingA}"]`)).toHaveCount(0);
      await expect(page.locator(`[data-task-card="${waitingB}"]`)).toHaveCount(0);

      const toggle = page.getByTestId("kanban-column-later-toggle-todo");
      await expect(toggle).toContainText("2");
      await toggle.getByRole("button").click();
      await expect(page.locator(`[data-task-card="${waitingA}"]`)).toBeVisible();
      await expect(page.locator(`[data-task-card="${waitingB}"]`)).toBeVisible();
    } finally {
      await Promise.all(ids.reverse().map((id) => deleteTask(page.request, BOARD_ID, id).catch(() => {})));
    }
  });
});
