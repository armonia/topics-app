/**
 * The hover toolbar of a message must not cover the first row of the turn.
 * Compares the rectangles of the toolbar and of the first row, then clicks the
 * centre of that row, at desktop and phone widths.
 *
 * @covers CHAT-USAB-12
 */
import { test, expect } from "@playwright/test";
import { goToApp, openTopic } from "./helpers";
import { createTopic, deleteTopic, resetPaneStore } from "./helpers/api-fixtures";
import { seedMessage } from "./helpers/seed-messages";
import { hermetic } from "./fixtures/hermetic";

hermetic(test);

test.describe("Message toolbar geometry", () => {
  let topicId: string;
  let topicName: string;

  test.beforeAll(async ({ request }) => {
    topicName = `toolbar-geo-${Date.now()}`;
    const topic = await createTopic(request, topicName);
    topicId = topic.id;
    const sessionKey = `topic:${topic.id.slice(0, 8)}`;
    await seedMessage(request, { sessionKey, role: "user", content: "sistema il modulo" });
    const actions = ["a", "b", "c"];
    for (const [i, f] of actions.entries()) {
      await seedMessage(request, {
        sessionKey,
        role: "assistant",
        content: "",
        toolCalls: [{ id: `geo-${i}`, name: "Read", args: { path: `/src/${f}.ts` }, status: "success", result: "ok" }],
      });
    }
    await seedMessage(request, { sessionKey, role: "assistant", content: "Fatto." });
  });

  test.afterAll(async ({ request }) => {
    if (topicId) await deleteTopic(request, topicId);
  });

  test.beforeEach(async ({ request }) => {
    await resetPaneStore(request, [topicId]);
  });

  for (const width of [1440, 375]) {
    test(`toolbar and first row do not overlap at ${width}`, async ({ page }) => {
      test.info().annotations.push({ type: "spec", description: "CHAT-USAB-12" });
      await page.setViewportSize({ width, height: 900 });
      await goToApp(page);
      await openTopic(page, new RegExp(topicName));

      const row = page.locator('[data-testid="tool-group-row"]').first();
      await expect(row).toBeVisible({ timeout: 15_000 });
      const message = page.locator('[data-testid="chat-message"]').nth(1);
      await message.hover();
      const toolbar = message.getByTestId("message-toolbar");
      await expect(toolbar).toBeVisible();

      const rowBox = (await row.boundingBox())!;
      const barBox = (await toolbar.boundingBox())!;
      const overlap =
        barBox.x < rowBox.x + rowBox.width &&
        barBox.x + barBox.width > rowBox.x &&
        barBox.y < rowBox.y + rowBox.height &&
        barBox.y + barBox.height > rowBox.y;
      await page.screenshot({ path: test.info().outputPath(`toolbar-hover-${width}.png`) });
      await test.info().attach(`toolbar-hover-${width}`, { path: test.info().outputPath(`toolbar-hover-${width}.png`), contentType: "image/png" });
      expect(overlap, "toolbar rectangle must not intersect the first row").toBe(false);

      // The centre of the first row opens it.
      await page.mouse.click(rowBox.x + rowBox.width / 2, rowBox.y + rowBox.height / 2);
      await expect(page.locator('[data-testid="tool-call-row-geo-0"]')).toBeVisible();
    });
  }
});
