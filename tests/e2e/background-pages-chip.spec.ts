/**
 * WHILE AN AGENT'S PAGE IS ACTIVE IN THE BACKGROUND, THE COLUMN SAYS SO (NATDEL-06).
 *
 * The desktop shell is faked, and the order that reaches the page from the
 * server through the shell is sent as the shell sends it.
 */
import { expect, test, type Page } from "@playwright/test";
import { createTopic, deleteTopic, resetPaneStore } from "./helpers/api-fixtures";
import { fakeTauriShell } from "./helpers/fake-tauri-shell";
import { goToApp } from "./helpers";
import { hermetic } from "./fixtures/hermetic";

hermetic(test);

const order = (page: Page, detail: Record<string, string>) =>
  page.evaluate((d) => { window.dispatchEvent(new CustomEvent("topics:background-page", { detail: d })); }, detail);

let topicId = "";
test.beforeAll(async ({ request }) => { topicId = (await createTopic(request, "Preventivo stampa volantini")).id; });
test.afterAll(async ({ request }) => { if (topicId) await deleteTopic(request, topicId); });

for (const width of [375, 768, 1440, 3440]) {
  for (const colorScheme of ["light", "dark"] as const) {
    test(`says how many pages, and goes with the last one: ${width} ${colorScheme}`, async ({ page, request }, testInfo) => {
      test.info().annotations.push({ type: "spec", description: "NATDEL-06" });
      await page.setViewportSize({ width, height: { 375: 812, 3440: 1440 }[width] ?? 900 });
      await page.emulateMedia({ colorScheme });
      await fakeTauriShell(page, () => (cmd: string) => {
        if (cmd === "browser_eval_js") return "";
        if (cmd.startsWith("browser_take_") || cmd === "browser_download_progress") return [];
        return null;
      });
      await resetPaneStore(request, [topicId]);
      await goToApp(page);
      const chip = page.getByTestId("background-pages-chip");
      await expect(chip).toHaveCount(0);

      await order(page, { op: "host", contextId: "task-1234abcd-a1", url: "https://claude.ai/login" });
      await expect(chip).toBeVisible();
      await expect(chip).toContainText("1 ");
      await page.screenshot({ path: testInfo.outputPath(`one-page-${width}-${colorScheme}.png`) });

      await order(page, { op: "host", contextId: "task-5678abcd-a1", url: "https://example.com/" });
      await expect(chip).toContainText("2 ");
      await page.screenshot({ path: testInfo.outputPath(`two-pages-${width}-${colorScheme}.png`) });

      await order(page, { op: "release", contextId: "task-1234abcd-a1" });
      await order(page, { op: "release", contextId: "task-5678abcd-a1" });
      await expect(chip).toHaveCount(0);
    });
  }
}
