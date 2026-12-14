/**
 * E2E: a chat another agent creates for the person (POST /api/topics inside a
 * project, with its first message) shows under its project in the column as a
 * closed row, with no tab ever opened (card 25abd7b7).
 *
 * @covers TOPIC-LISTED-01
 */
import { test, expect, type Page } from "@playwright/test";
import { mkdirSync } from "node:fs";
import { deleteTopic, resetPaneStore } from "./helpers/api-fixtures";
import { canonicalTmpDir, removeTmpDir } from "./helpers/file-project";
import { E2E_BASE } from "./helpers/test-server";
import { goToApp } from "./helpers";
import { hermetic } from "./fixtures/hermetic";

hermetic(test);

const row = (page: Page, id: string) => page.locator(`[data-order-id="${id}"] [role="treeitem"]`).first();

test("a chat created by an agent inside a project is a closed row under it, never opened", async ({ page, request }) => {
  test.info().annotations.push({ type: "spec", description: "TOPIC-LISTED-01" });
  const projectPath = canonicalTmpDir("e2e-listed-chat");
  mkdirSync(projectPath, { recursive: true });
  // Raw POST, as a hand-off does: no pane is seeded, nobody opens the tab.
  const res = await request.post(`${E2E_BASE}/api/topics`, {
    data: { name: `Handed over ${Date.now()}`, projectPath, provider: "topics" },
    ignoreHTTPSErrors: true,
  });
  expect(res.status()).toBe(201);
  const chat = (await res.json()) as { id: string; name: string; listed?: boolean };
  expect(chat.listed).toBe(true);
  try {
    await resetPaneStore(request, []);
    await goToApp(page);
    const chatRow = row(page, chat.id);
    await expect(chatRow).toBeVisible({ timeout: 15_000 });
    await expect(chatRow).toHaveAttribute("data-tab-state", "closed");
    await expect(chatRow).toContainText(chat.name);
    await page.screenshot({ path: test.info().outputPath("listed-chat-sidebar.png") });
  } finally {
    await deleteTopic(request, chat.id).catch(() => {});
    removeTmpDir(projectPath);
  }
});
