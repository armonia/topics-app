import { test } from "./fixtures/layout.fixture";
import { expect } from "@playwright/test";
import { goToApp } from "./helpers";
import { deleteTopic, seedPaneStore, seedTopicIntoSidebar } from "./helpers/api-fixtures";
import { hermetic } from "./fixtures/hermetic";
import { E2E_BASE } from "./helpers/test-server";
import { mkdirSync } from "fs";
import { canonicalTmpDir, removeTmpDir } from "./helpers/file-project";
import { createPaneId } from "../../client/src/state/pane/adapters/paneConfig";

hermetic(test);

const PROJECT_PATH = canonicalTmpDir("e2e-project-tab-closed");

async function projectPaneIds(request: import("@playwright/test").APIRequestContext): Promise<string[]> {
  const res = await request.get(`${E2E_BASE}/api/ui-state/pane-store-v2`, { ignoreHTTPSErrors: true });
  const body = (await res.json()) as { value?: { panes?: Record<string, unknown> }; panes?: Record<string, unknown> };
  const panes = body?.value?.panes ?? body?.panes ?? {};
  return Object.keys(panes).filter((id) => id.startsWith("project:"));
}

test.describe("@project-tab-closed project tab closed by the user", () => {
  let topicId: string | null = null;

  test.afterAll(async ({ request }) => {
    if (topicId) await deleteTopic(request, topicId).catch(() => {});
    removeTmpDir(PROJECT_PATH);
  });

  /** @covers PROJECT-TABS-CLOSED-01 */
  test("PROJECT-TABS-CLOSED-01: an agent chat does not reopen a closed project tab", async ({ page, request }, testInfo) => {
    mkdirSync(PROJECT_PATH, { recursive: true });
    const paneId = createPaneId("project", PROJECT_PATH);

    // An agent creates a chat in that project: the helper opens it in the store.
    // `listed: true` is what a hand-off chat made for the person carries: it
    // shows as a closed row under its project while no tab holds it.
    const res = await request.post(`${E2E_BASE}/api/topics`, {
      data: { name: `Agent-chat-${Date.now()}`, projectPath: PROJECT_PATH, listed: true },
      ignoreHTTPSErrors: true,
    });
    expect(res.ok()).toBe(true);
    const topic = (await res.json()) as { id: string; name: string };
    topicId = topic.id;
    await seedTopicIntoSidebar(request, topic.id);

    // The user had closed this project's tab: a durable tombstone, no pane.
    await seedPaneStore(request, async () => {
      const res = await request.get(`${E2E_BASE}/api/ui-state/pane-store-v2`, { ignoreHTTPSErrors: true });
      const body = (await res.json()) as { value?: Record<string, unknown> };
      const cur = (body.value ?? {}) as { tombstones?: Record<string, number> };
      return { ...cur, tombstones: { ...(cur.tombstones ?? {}), [paneId]: Date.now() } };
    });
    await goToApp(page);

    // DELIBERATE FIXED WAIT: the assertion below is that no project pane appeared.
    await page.waitForTimeout(5000);
    expect(await projectPaneIds(request)).toEqual([]);

    // A click on the chat in the sidebar reopens the project tab.
    // The project row is folded: its chevron unfolds the chat rows without opening a tab.
    const sidebar = page.locator('[aria-label="Topics sidebar"]');
    await sidebar.getByRole("tree").locator("svg.lucide-chevron-right").first().click();
    expect(await projectPaneIds(request)).toEqual([]);
    const row = sidebar.getByText(topic.name).first();
    await expect(row).toBeVisible({ timeout: 10_000 });
    await page.screenshot({ path: testInfo.outputPath("project-tab-closed-chat-in-sidebar.png") });
    await row.click();
    await expect.poll(() => projectPaneIds(request), { timeout: 10_000 }).toHaveLength(1);
    await page.screenshot({ path: testInfo.outputPath("project-tab-reopened-after-click.png") });
  });
});
