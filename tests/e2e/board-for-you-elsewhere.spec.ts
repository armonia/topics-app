/**
 * «At work», for a card running on another computer: this window hears nothing of its turn, so the row asks again while
 * it is in sight, and not at all while the window is hidden.
 *
 * @covers KANBAN-108
 */
import { expect, type Page } from "@playwright/test";
import { mkdirSync, writeFileSync } from "node:fs";
import { test } from "./fixtures/layout.fixture";
import { hermetic } from "./fixtures/hermetic";
import { createTopic, deleteTask, deleteTopic, holdDispatchReconcile, resetPaneStore } from "./helpers/api-fixtures";
import { boardIdFor, ensureBoardProject } from "./helpers/board-project";
import { canonicalTmpRoot, removeTmpDir } from "./helpers/file-project";

hermetic(test, { boardOpens: "for-you" });
test.describe.configure({ timeout: 150_000 });
test.use({ viewport: { width: 1440, height: 900 } });

const hide = (page: Page, hidden: boolean) => page.evaluate((h) => {
  Object.defineProperty(document, "hidden", { configurable: true, get: () => h });
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => (h ? "hidden" : "visible") });
  document.dispatchEvent(new Event("visibilitychange"));
}, hidden);

test("the sentence of a card running elsewhere changes by itself, and a hidden window asks nothing", async ({ page }) => {
  const request = page.request;
  const root = `${canonicalTmpRoot()}/e2e-elsewhere-${Date.now()}`;
  const dir = `${root}/Studio/Sito vetrina`;
  mkdirSync(dir, { recursive: true });
  writeFileSync(`${dir}/package.json`, JSON.stringify({ name: "Sito vetrina" }));
  const board = boardIdFor(dir);
  await ensureBoardProject(request, board);
  const made = await request.post(`/api/boards/${board}/tasks`, { data: { text: "Rifare le foto della galleria", status: "in_progress", createdBy: "agent:board", source: "riunione del lunedì" } });
  expect(made.ok()).toBe(true);
  const id = ((await made.json()) as { id: string }).id;
  const session = (await createTopic(request, "Al lavoro altrove")).id;
  await holdDispatchReconcile(request, 120_000);
  expect((await request.post(`/api/test/tasks/${id}/bind-topic`, { data: { topicId: session, dispatchState: "working" } })).ok()).toBe(true);
  await resetPaneStore(request, []);
  // Run on another computer, as the server says it of such a card; its turn is told by the peek alone.
  await page.route("**/api/all-boards/tasks*", async (route) => {
    // Without the validator of the last read: a «not modified» has no body to change.
    const res = await route.fetch({ headers: { ...route.request().headers(), "if-none-match": "" } });
    const body = (await res.json()) as { tasks: Array<{ id: string; runComputerName?: string }> };
    for (const t of body.tasks) if (t.id === id) t.runComputerName = "Studio PC";
    await route.fulfill({ response: res, json: body });
  });
  let said = "Sto scaricando le foto";
  let asked = 0;
  await page.route(`**/api/all-boards/tasks/${id}/peek`, async (route) => {
    asked++;
    await route.fulfill({ json: { peek: { state: "working", since: new Date().toISOString(), lines: [said], tool: null, tokens: null, costCents: null } } });
  });
  try {
    await page.goto("/");
    await expect(async () => {
      await page.evaluate(() => window.dispatchEvent(new CustomEvent("topics:open-utility", { detail: { type: "board" } })));
      await expect(page.getByTestId("for-you-view")).toBeVisible({ timeout: 2_000 });
    }).toPass({ timeout: 30_000 });
    await page.getByTestId("for-you-aside-toggle").click();
    const row = page.getByTestId("for-you-working-row");
    await expect(row).toContainText("Sto scaricando le foto", { timeout: 30_000 });
    said = "Ora le ridimensiono";
    await expect(row).toContainText("Ora le ridimensiono", { timeout: 30_000 });
    await hide(page, true);
    const before = asked;
    // DELIBERATE FIXED WAIT: what is asserted is that nothing is asked for this long, longer than two polls.
    await page.waitForTimeout(25_000);
    expect(asked, "a hidden window asks nothing").toBe(before);
    said = "Ho finito le foto";
    await hide(page, false);
    await expect(row).toContainText("Ho finito le foto", { timeout: 5_000 });
  } finally {
    await deleteTask(request, board, id);
    await deleteTopic(request, session);
    removeTmpDir(root);
  }
});
