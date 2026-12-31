/**
 * A PAGE AN AGENT USES WITH NO WINDOW SHOWING IT IS SAID WHERE IT BELONGS (NATDEL-06):
 * on the row of its chat, in the panel over that chat's field, on its card, and no
 * longer at the foot of the column. The sign opens the page.
 *
 * The desktop shell is faked, and the order that reaches the page from the server
 * through the shell is sent as the shell sends it.
 *
 * @covers NATDEL-06
 */
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { expect, test, type Page } from "@playwright/test";
import { projectIdForPath } from "../../shared/board";
import { createTopic, deleteTopic, resetPaneStore } from "./helpers/api-fixtures";
import { apiCreateTask, openGlobalBoard } from "./helpers/board-topbar";
import { fakeTauriShell } from "./helpers/fake-tauri-shell";
import { canonicalTmpDir } from "./helpers/file-project";
import { seedMessage } from "./helpers/seed-messages";
import { E2E_BASE } from "./helpers/test-server";
import { goToApp } from "./helpers";
import { hermetic } from "./fixtures/hermetic";

hermetic(test);

const NAME = "Preventivo stampa volantini";
const DIR = canonicalTmpDir("e2e-page-in-use");
const BOARD = projectIdForPath(DIR);
const order = (page: Page, detail: Record<string, string>) =>
  page.evaluate((d) => { window.dispatchEvent(new CustomEvent("topics:background-page", { detail: d })); }, detail);

let topicId = "";
let taskId = "";
let contextId = "";
test.beforeAll(async ({ request }) => {
  mkdirSync(DIR, { recursive: true });
  writeFileSync(`${DIR}/package.json`, JSON.stringify({ name: "volantini" }));
  topicId = (await createTopic(request, NAME)).id;
  const sessionKey = `topic:${topicId.slice(0, 8)}`;
  const asked = await seedMessage(request, { sessionKey, role: "user", content: "Quanto costano mille volantini?" });
  await seedMessage(request, { sessionKey, role: "assistant", content: "Guardo i prezzi della tipografia e te li scrivo qui.", parentId: asked.id });
  taskId = (await apiCreateTask(request, BOARD, "Confrontare tre tipografie", "todo")).split(":")[1]!;
  contextId = `task-${taskId.slice(0, 8)}-nprezzi`;
  const put = await request.put(`${E2E_BASE}/api/ui-state/task-browser-tabs:${taskId}`, {
    data: { tabs: [{ contextId, url: "https://example.com/", title: "Prezzi", seq: 0, titleSource: "agent" }], activeContextId: contextId, nextSeq: 1 },
  });
  expect(put.ok()).toBe(true);
});
test.afterAll(async ({ request }) => {
  await request.delete(`${E2E_BASE}/api/boards/${BOARD}/tasks/${taskId}`).catch(() => {});
  await deleteTopic(request, topicId);
  rmSync(DIR, { recursive: true, force: true });
});
test.beforeEach(async ({ page, request }) => {
  await fakeTauriShell(page, () => (cmd: string) => {
    if (cmd === "browser_eval_js") return "";
    if (cmd.startsWith("browser_take_") || cmd === "browser_download_progress") return [];
    return null;
  });
  await resetPaneStore(request, [topicId]);
});

for (const [width, height] of [[390, 844], [834, 1112], [1440, 900], [3440, 1440]] as const) for (const colorScheme of ["light", "dark"] as const) {
  test(`said on the chat's row and in its panel, and gone with the page: ${width} ${colorScheme}`, async ({ page }, info) => {
    await page.setViewportSize({ width, height });
    await page.emulateMedia({ colorScheme });
    await goToApp(page);
    const row = page.getByRole("treeitem", { name: new RegExp(NAME) }).first();
    const sign = row.getByTestId("pages-in-use-chip");
    await expect(row).toBeVisible({ timeout: 15_000 });
    await expect(sign).toHaveCount(0);

    await order(page, { op: "host", contextId, url: "https://example.com/", agentTopicId: topicId });
    await expect(sign).toBeVisible();
    await expect(sign).toHaveAttribute("aria-label", /example\.com/);
    await page.screenshot({ path: info.outputPath(`page-in-use-row-${width}-${colorScheme}.png`) });

    await row.click();
    const inPanel = page.getByTestId("chat-work-page").filter({ visible: true });
    await expect(inPanel).toHaveText("usa example.com", { timeout: 15_000 });
    // The transcript is up: while it loads, a skeleton stands behind the last message.
    await expect(page.getByTestId("chat-skeleton").filter({ visible: true })).toHaveCount(0);
    await page.screenshot({ path: info.outputPath(`page-in-use-panel-${width}-${colorScheme}.png`) });

    await order(page, { op: "release", contextId });
    await expect(sign).toHaveCount(0);
    await expect(inPanel).toHaveCount(0);
  });
}

test("the sign on the card names the site and opens the page in the card", async ({ page }, info) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/");
  await openGlobalBoard(page);
  await order(page, { op: "host", contextId, url: "https://example.com/" });
  const sign = page.locator(`[data-task-card="${taskId}"]`).getByTestId("card-page-in-use");
  await expect(sign).toHaveText("usa example.com");
  await sign.scrollIntoViewIfNeeded();
  await page.screenshot({ path: info.outputPath("page-in-use-card.png") });
  await sign.click();
  await expect(page.getByTestId("task-detail-drawer")).toBeVisible({ timeout: 15_000 });
});
