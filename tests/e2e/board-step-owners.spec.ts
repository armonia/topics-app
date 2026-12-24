/**
 * Who does each step, on the card itself: whose turn it is, "I'll take it",
 * "Give it back to the AI" and the choice per step, at desktop and phone width.
 *
 * @covers KANBAN-RECON-03, KANBAN-RECON-04
 */
import { test, expect, type Page } from "@playwright/test";
import { mkdirSync, realpathSync, writeFileSync } from "fs";
import { createTopic, deleteTask, deleteTopic } from "./helpers/api-fixtures";
import { E2E_BASE } from "./helpers/test-server";
import { hermetic } from "./fixtures/hermetic";
import { projectIdForPath } from "../../shared/board";
import { removeTmpDir } from "./helpers/file-project";

hermetic(test);

const PROJECT_PATH = `${realpathSync("/tmp")}/e2e-owners-${Date.now()}`;
const PROJECT_ID = projectIdForPath(PROJECT_PATH);
const created: string[] = [];
let topicId: string | null = null;

test.describe("who does each step, on the card", () => {
  test.beforeAll(async ({ request }) => {
    mkdirSync(PROJECT_PATH, { recursive: true });
    writeFileSync(`${PROJECT_PATH}/package.json`, JSON.stringify({ name: "e2e-owners" }));
    topicId = (await createTopic(request, "E2E-Owners", { projectPath: PROJECT_PATH })).id;
  });

  test.afterAll(async ({ request }) => {
    for (const id of created) await deleteTask(request, PROJECT_ID, id);
    if (topicId) await deleteTopic(request, topicId);
    removeTmpDir(PROJECT_PATH);
  });

  async function flow(page: Page, width: "desktop" | "phone") {
    const res = await page.request.post(`${E2E_BASE}/api/boards/${PROJECT_ID}/tasks`, { data: { text: "Rewrite the pricing page" } });
    expect(res.ok()).toBe(true);
    const id = ((await res.json()) as { id: string }).id;
    created.push(id);
    // In the queue (dispatch is off on the test server): the AI's turn until somebody says otherwise.
    expect((await page.request.patch(`${E2E_BASE}/api/boards/${PROJECT_ID}/tasks/${id}`, { data: { status: "todo" } })).ok()).toBe(true);
    await page.goto(`/task/${id}`);
    const panel = page.getByTestId("task-owners");
    const turn = page.getByTestId("task-turn").locator("[data-who]");
    await expect(turn).toBeVisible({ timeout: 15000 });
    await expect(turn).toHaveAttribute("data-who", "ai");
    await expect(turn).toHaveAttribute("data-step", "work");

    await turn.click();
    await expect(panel).toBeVisible();
    await page.getByTestId("task-take").click();
    await expect(turn).toHaveAttribute("data-who", "person");
    await expect(page.getByTestId("task-give-back")).toBeVisible();
    await expect(page.getByTestId("task-owner-review-ai")).toBeVisible();
    await page.screenshot({ path: test.info().outputPath(`owners-taken-${width}.png`) });

    await page.getByTestId("task-give-back").click();
    await expect(turn).toHaveAttribute("data-who", "ai");

    await page.getByTestId("task-owner-work-person").click();
    await expect(page.getByTestId("task-owner-work-person")).toHaveAttribute("aria-pressed", "true");
    await expect(turn).toHaveAttribute("data-who", "person");
    // The choice is the card's, stored: a reload finds it.
    await page.reload();
    await expect(turn).toHaveAttribute("data-who", "person", { timeout: 15000 });
    await turn.click();
    await expect(page.getByTestId("task-owner-work-person")).toHaveAttribute("aria-pressed", "true");
    await page.screenshot({ path: test.info().outputPath(`owners-choice-${width}.png`) });

    // No horizontal scroll in the popover at either width.
    expect(await panel.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
  }

  test("desktop width", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await flow(page, "desktop");
  });

  test("phone width", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await flow(page, "phone");
  });
});
