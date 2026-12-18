/**
 * THE PHONE CHROME ROW IS 44PX, WITH A CHAT OPEN.
 *
 * Below 768px the row that holds the tab buttons is 44px (`CHROME_BAR_PHONE_H`),
 * not 40: the 44px buttons used to stick out 2px above and below. The shot is
 * taken with a chat open and the tab row on screen, and uploaded in `e2e-screens`.
 *
 * @covers MOBILE-CHROME-10
 *
 * CHROMEROW-01  the visible chrome row is 44px tall at 390px wide
 * CHROMEROW-02  every button in it sits inside the row and inside the viewport
 */
import { test, expect } from "@playwright/test";
import { createTopic, deleteTopic, resetPaneStore } from "./helpers/api-fixtures";
import { E2E_BASE } from "./helpers/test-server";
import { hermetic } from "./fixtures/hermetic";

hermetic(test);

test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

const ROW = ".pane-chrome-bar";

let topicId = "";
const NAME = `Chrome row 44 ${Date.now()}`;

test.beforeAll(async ({ request }) => {
  topicId = (await createTopic(request, NAME)).id;
  await request.post(`${E2E_BASE}/api/topics/${topicId}/system-message`, {
    data: { content: "A chat with something in it" },
    ignoreHTTPSErrors: true,
  });
  await resetPaneStore(request, [topicId]);
});

test.afterAll(async ({ request }) => {
  await resetPaneStore(request, []);
  await deleteTopic(request, topicId);
});

test("CHROMEROW-01/02: the row is 44px and its buttons stay inside it", async ({ page }, testInfo) => {
  test.info().annotations.push({ type: "spec", description: "CHROMEROW-01" });
  await page.goto(E2E_BASE);
  await expect(page.locator('[data-testid="mobile-chrome-bar"]')).toBeVisible({ timeout: 15000 });
  await page.getByText(NAME).first().tap();
  await expect(page.getByTestId("chat-message-list")).toBeVisible({ timeout: 15000 });
  await expect(page.locator(`${ROW}:visible`).first()).toBeVisible();

  const m = await page.evaluate((sel) => {
    const row = Array.from(document.querySelectorAll<HTMLElement>(sel))
      .find((e) => e.getBoundingClientRect().height > 0)!;
    const r = row.getBoundingClientRect();
    const buttons = Array.from(row.querySelectorAll<HTMLElement>("button"))
      .map((b) => b.getBoundingClientRect())
      .filter((b) => b.width > 0 && b.height > 0)
      .map((b) => ({ top: b.top, bottom: b.bottom, left: b.left, right: b.right }));
    return { top: r.top, bottom: r.bottom, height: r.height, buttons, vw: innerWidth, vh: innerHeight };
  }, ROW);

  await page.screenshot({ path: testInfo.outputPath("chrome-row-44-chat-390.png") });

  expect(m.height).toBe(44);
  expect(m.buttons.length).toBeGreaterThan(0);
  for (const b of m.buttons) {
    expect(b.top).toBeGreaterThanOrEqual(m.top - 0.5);
    expect(b.bottom).toBeLessThanOrEqual(m.bottom + 0.5);
    expect(b.top).toBeGreaterThanOrEqual(0);
    expect(b.left).toBeGreaterThanOrEqual(0);
    expect(b.right).toBeLessThanOrEqual(m.vw);
    expect(b.bottom).toBeLessThanOrEqual(m.vh);
  }
});
