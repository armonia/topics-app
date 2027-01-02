/**
 * THE WEEKLY CAP BEFORE IT STOPS ANYBODY (card 6d3411be).
 *
 * The line above the composer and on top of the board, the choice of another
 * cap, and the strip of a raise in its last day, at phone and desktop width. The
 * readings are invented and answered here: the hub is not part of the test
 * server. What the server does with them is proved in `server-metering`.
 *
 * @covers USAGE-CAP-ANYTIME-01
 */
import { expect, test, type Page } from "@playwright/test";
import { hermetic } from "./fixtures/hermetic";
import { goToApp } from "./helpers";
import { openAddMenuItem } from "./helpers/add-menu";
import { resetPaneStore } from "./helpers/api-fixtures";
import { projectRow } from "./helpers/project-row";
import { openMainChat, openSceneInSidebar, seedScene, type Scene } from "./helpers/shot-scene";
import { canonicalTmpRoot } from "./helpers/test-server";

hermetic(test);
test.describe.configure({ mode: "serial", timeout: 120_000 });

interface Cap { usedPct: number; capPct: number; raisedUntil: number | null }

/** Answers the readings for the scene's main project, and keeps what the person sends. */
async function serveCap(page: Page, path: string, cap: Cap): Promise<unknown[]> {
  const sent: unknown[] = [];
  await page.route(/\/api\/usage\/weekly-budgets/, async (route) => {
    const request = route.request();
    if (request.method() === "POST") {
      const body = request.postDataJSON() as { pct: number; renew?: boolean };
      sent.push(body);
      cap.capPct = body.pct;
      cap.raisedUntil = Date.now() + (body.renew ? 7.5 : 3) * 86_400_000;
      return route.fulfill({ json: { ok: true } });
    }
    const row = { projectId: "p", path, hubProject: "acme-web", baseCapPct: 20, capSource: cap.raisedUntil ? "raised" : "set", over: cap.usedPct >= cap.capPct, suggestedRaisePct: 30, ...cap };
    return route.fulfill({ json: { projects: [row], sessionPath: path } });
  });
  return sent;
}

test.describe("the weekly cap of a project", () => {
  let scene: Scene | null = null;

  test.beforeEach(async ({ request }) => {
    scene = await seedScene(request, `${canonicalTmpRoot()}/e2e-weekly-cap-${Date.now().toString(36)}`, undefined, { open: false });
    await resetPaneStore(request, []);
    await openSceneInSidebar(request, scene);
  });
  test.afterEach(async ({ request }) => { await scene?.cleanup(request); scene = null; });

  for (const { w, h } of [{ w: 390, h: 844 }, { w: 1440, h: 900 }]) {
    test(`is read and changed from a chat before it is reached, at ${w}px`, async ({ page }, testInfo) => {
      const sent = await serveCap(page, scene!.dirOf("acme-web"), { usedPct: 16, capPct: 20, raisedUntil: null });
      await page.setViewportSize({ width: w, height: h });
      await goToApp(page);
      await openMainChat(page, scene!);
      await expect(page.getByTestId("chat-skeleton").filter({ visible: true })).toHaveCount(0);
      const line = page.getByTestId("weekly-budget-line-chat");
      await expect(line).toContainText("16% di 20%");
      await line.getByTestId("weekly-budget-change").click();
      await expect(line.getByTestId("weekly-budget-cap-20")).toHaveAttribute("aria-checked", "true");
      await page.screenshot({ path: testInfo.outputPath(`cap-change-${w}.png`) });
      await line.getByTestId("weekly-budget-cap-30").click();
      // 16 of 30 is below three quarters: the chat goes quiet again.
      await expect(line).toHaveCount(0);
      expect(sent).toEqual([{ pct: 30 }]);
    });

    test(`asks in the last day of a raise, at ${w}px`, async ({ page }, testInfo) => {
      const sent = await serveCap(page, scene!.dirOf("acme-web"), { usedPct: 34, capPct: 45, raisedUntil: Date.now() + 20 * 3_600_000 });
      await page.setViewportSize({ width: w, height: h });
      await goToApp(page);
      await openMainChat(page, scene!);
      await expect(page.getByTestId("chat-skeleton").filter({ visible: true })).toHaveCount(0);
      const strip = page.getByTestId("weekly-budget-strip-chat");
      await expect(strip).toHaveAttribute("data-reason", "expiring");
      await page.screenshot({ path: testInfo.outputPath(`cap-expiring-${w}.png`) });
      await strip.getByTestId("weekly-budget-raise").click();
      await expect(strip).toHaveCount(0);
      await expect(page.getByTestId("weekly-budget-line-chat")).toContainText("34% di 45%");
      expect(sent).toEqual([{ pct: 45, renew: true }]);
    });
  }

  test("below three quarters a chat shows no line and the board does", async ({ page }, testInfo) => {
    await serveCap(page, scene!.dirOf("acme-web"), { usedPct: 14, capPct: 20, raisedUntil: null });
    await page.setViewportSize({ width: 1440, height: 900 });
    await goToApp(page);
    const read = page.waitForResponse((answer) => answer.url().includes("/api/usage/weekly-budgets?session="));
    await openMainChat(page, scene!);
    await read;
    await expect(page.getByTestId("chat-skeleton").filter({ visible: true })).toHaveCount(0);
    await expect(page.getByTestId("weekly-budget-line-chat")).toHaveCount(0);
    await page.screenshot({ path: testInfo.outputPath("cap-quiet-1440.png") });
    await (await openAddMenuItem(page)).click();
    await expect(page.getByTestId("weekly-budget-line-board")).toContainText("14% di 20%");
    await expect(page.getByTestId("weekly-budget-line-chat")).toHaveCount(0);
  });

  test("is changed from the board too", async ({ page }, testInfo) => {
    const sent = await serveCap(page, scene!.dirOf("acme-web"), { usedPct: 14, capPct: 20, raisedUntil: null });
    await page.setViewportSize({ width: 1440, height: 900 });
    await goToApp(page);
    await projectRow(page, "acme-web").click();
    await (await openAddMenuItem(page)).click();
    const line = page.getByTestId("weekly-budget-line-board");
    await line.getByTestId("weekly-budget-change").click();
    await page.screenshot({ path: testInfo.outputPath("cap-board-1440.png") });
    await line.getByTestId("weekly-budget-cap-10").click();
    await expect(page.getByTestId("weekly-budget-strip-board")).toHaveAttribute("data-reason", "over");
    expect(sent).toEqual([{ pct: 10 }]);
  });
});
