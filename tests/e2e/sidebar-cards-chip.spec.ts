/**
 * THE CARDS OF A CHAT LIVE IN ITS ROW, LIKE ITS SUB-AGENTS (17/12).
 *
 * Asked: «il numero di card forse si può mettere non sotto la tab ma
 * direttamente dentro la tab come se fosse un sotto agente?». The count of the
 * open cards a chat opened used to be a row of its own under the chat. Now the
 * chat is one row: the count sits in a chip beside the name, and the chip opens
 * the cards under the row, as the row's chevron opens its sub-agents.
 *
 * Real pieces: the board door (cards born with the chat as opener), the move
 * route that nests one chat under another (a sub-agent row), the sidebar.
 *
 * @covers LAYOUT-43
 */
import { mkdirSync } from "node:fs";
import { expect, test, type Page } from "@playwright/test";
import { hermetic } from "./fixtures/hermetic";
import { createTopic, deleteTask, deleteTopic, resetPaneStore } from "./helpers/api-fixtures";
import { E2E_BASE } from "./helpers/test-server";
import { canonicalTmpRoot, removeTmpDir } from "./helpers/file-project";
import { goToApp } from "./helpers";
import { projectIdForPath } from "../../shared/board";

hermetic(test);
test.use({ viewport: { width: 1440, height: 900 } });
test.describe.configure({ timeout: 90_000 });

const STAMP = Date.now();
const PROJECT_PATH = `${canonicalTmpRoot()}/e2e-sidebar-cards-chip-${STAMP}`;

const row = (page: Page, name: string) => page.getByRole("treeitem", { name, exact: true });

test("a chat with two cards and a sub-agent is one row, the cards counted in a chip that opens them", async ({ page, request }) => {
  test.info().annotations.push({ type: "spec", description: "LAYOUT-43" });
  mkdirSync(PROJECT_PATH, { recursive: true });
  const projectId = projectIdForPath(PROJECT_PATH);
  const parent = await createTopic(request, `E2E madre card ${STAMP}`);
  const child = await createTopic(request, `E2E figlia card ${STAMP}`);
  const cardIds: string[] = [];
  try {
    await resetPaneStore(request, [parent.id, child.id]);
    const moved = await request.post(`${E2E_BASE}/api/topics/${child.id}/move`, { data: { parent: parent.id } });
    expect(moved.ok(), await moved.text()).toBe(true);
    for (const text of ["E2E card uno", "E2E card due"]) {
      const res = await request.post(`${E2E_BASE}/api/boards/${projectId}/tasks`, {
        data: { text: `${text} ${STAMP}`, status: "review", originTopicId: parent.id },
      });
      expect(res.status(), await res.text()).toBe(201);
      cardIds.push(((await res.json()) as { id: string }).id);
    }

    await goToApp(page);
    await page.keyboard.press("Escape");
    const parentRow = row(page, parent.name);
    await expect(parentRow).toBeVisible({ timeout: 15_000 });
    const chip = parentRow.getByTestId("topic-cards-chip");
    await expect(chip, "the cards' count is not in the chat's row").toBeVisible({ timeout: 15_000 });
    await expect(chip).toHaveAttribute("data-count", "2");
    await expect(chip).toContainText("2");
    // In the same row as the sub-agents' accordion, on the same line as the name.
    const agents = parentRow.getByTestId("subagents-accordion");
    await expect(agents).toBeVisible();
    const name = parentRow.locator('[data-row-name="chat"]');
    const [chipBox, nameBox, rowBox] = await Promise.all([chip.boundingBox(), name.boundingBox(), parentRow.boundingBox()]);
    expect(chipBox!.y).toBeGreaterThanOrEqual(rowBox!.y);
    expect(chipBox!.y + chipBox!.height).toBeLessThanOrEqual(rowBox!.y + rowBox!.height);
    expect(chipBox!.x).toBeGreaterThan(nameBox!.x);
    // No child row for the cards any more.
    await expect(page.getByTestId("topic-cards-nest")).toHaveCount(0);
    await expect(page.getByTestId("topic-cards-toggle")).toHaveCount(0);
    await expect(page.getByTestId("topic-card-row")).toHaveCount(0);
    await page.screenshot({ path: test.info().outputPath("after-1440.png") });

    // The chip opens the cards, under the row.
    await chip.click();
    await expect(chip).toHaveAttribute("aria-expanded", "true");
    await expect(page.getByTestId("topic-card-row")).toHaveCount(2);
    await page.screenshot({ path: test.info().outputPath("after-1440-open.png") });
    await chip.click();
    await expect(page.getByTestId("topic-card-row")).toHaveCount(0);

    // On a phone the sidebar is a drawer, opened from the corner.
    await page.setViewportSize({ width: 375, height: 812 });
    const drawer = page.locator('[data-testid="sidebar-toggle"]:visible, [data-testid="sidebar-reopen"]:visible').first();
    await expect(drawer).toBeVisible({ timeout: 10_000 });
    await drawer.click();
    await expect(parentRow).toBeVisible({ timeout: 10_000 });
    await expect(chip).toBeVisible();
    await page.screenshot({ path: test.info().outputPath("after-375.png") });
  } finally {
    for (const id of cardIds) await deleteTask(request, projectId, id).catch(() => {});
    await deleteTopic(request, child.id).catch(() => {});
    await deleteTopic(request, parent.id).catch(() => {});
    removeTmpDir(PROJECT_PATH);
  }
});
