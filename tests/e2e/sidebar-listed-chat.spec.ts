/**
 * E2E: a chat another agent creates for the person (POST /api/topics inside a
 * project, with its first message) shows under its project in the column as a
 * closed row, with no tab ever opened.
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

/** The chat's row in the column, wherever its project nests it. */
const row = (page: Page, name: string) => page.getByRole("treeitem", { name: new RegExp(name) }).first();

test("a chat created by an agent inside a project is a closed row under it, never opened", async ({ page, request }) => {
  test.info().annotations.push({ type: "spec", description: "TOPIC-LISTED-01" });
  const projectPath = canonicalTmpDir("e2e-listed-chat");
  mkdirSync(projectPath, { recursive: true });
  // Raw POST, as a hand-off does: no pane is seeded, nobody opens the tab.
  // `listed: true` instead of a first message keeps a real turn out of the run;
  // the first-message path is covered by tests/integration/topic-listed.test.ts.
  const res = await request.post(`${E2E_BASE}/api/topics`, {
    data: { name: `Handed over ${Date.now()}`, projectPath, provider: "topics", listed: true },
    ignoreHTTPSErrors: true,
  });
  expect(res.status()).toBe(201);
  const chat = (await res.json()) as { id: string; name: string; listed?: boolean };
  expect(chat.listed).toBe(true);
  try {
    await resetPaneStore(request, []);
    await goToApp(page);
    // The project row shows because the listed chat holds it; open its
    // accordion if it starts collapsed, the gesture a person would make.
    const projectName = projectPath.split("/").pop()!;
    await expect(page.getByTestId(`project-toggle-${projectName}`)).toBeVisible({ timeout: 15_000 });
    const expand = page.getByRole("button", { name: `Expand ${projectName}` });
    if (await expand.isVisible()) await expand.click();
    const chatRow = row(page, chat.name);
    await expect(chatRow).toBeVisible({ timeout: 15_000 });
    await expect(chatRow).toHaveAttribute("data-tab-state", "closed");
    await expect(chatRow).toContainText(chat.name);
    await page.screenshot({ path: test.info().outputPath("listed-chat-sidebar.png") });
  } finally {
    await deleteTopic(request, chat.id).catch(() => {});
    removeTmpDir(projectPath);
  }
});
// scratch: run me
