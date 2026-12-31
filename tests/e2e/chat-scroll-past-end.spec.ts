import { test, expect } from "@playwright/test";
import { goToApp, openTopic } from "./helpers";
import { createTopic, deleteTopic, resetPaneStore } from "./helpers/api-fixtures";
import { E2E_BASE } from "./helpers/test-server";
import { hermetic } from "./fixtures/hermetic";

hermetic(test);

/**
 * A view left past the end of its list shows an empty screen. No test browser
 * leaves it there by itself, so the scroller is made to REPORT such an offset
 * until the app writes one: this checks the recovery, not the WebKit fault.
 *
 * @covers CHAT-SCROLL-03
 */
test.describe("chat scrolled past the end", () => {
  let topicId = "";
  let topicName = "";

  test.beforeAll(async ({ request }) => {
    topicName = `past-end-${Date.now()}`;
    topicId = (await createTopic(request, topicName)).id;
    for (let i = 0; i < 40; i++) {
      await request.post(`${E2E_BASE}/api/topics/${topicId}/system-message`, {
        data: { content: `#${i + 1} ${"A paragraph that wraps over a few lines. ".repeat(6)}` },
        ignoreHTTPSErrors: true,
      });
    }
  });

  test.afterAll(async ({ request }) => {
    if (topicId) await deleteTopic(request, topicId);
  });

  test.beforeEach(async ({ request }) => {
    await resetPaneStore(request, [topicId]);
  });

  test("a reader who scrolled up is brought back to the end", async ({ page }) => {
    await goToApp(page);
    await openTopic(page, new RegExp(topicName));
    const scroller = page.locator('[data-testid="virtuoso-scroller"], [data-virtuoso-scroller]').first();
    const gap = () => scroller.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight);
    await expect.poll(() => scroller.evaluate((el) => el.scrollHeight - el.clientHeight), { timeout: 15_000 }).toBeGreaterThan(1500);
    await expect.poll(gap).toBeLessThanOrEqual(8);
    await scroller.hover();
    await page.mouse.wheel(0, -900);
    await expect.poll(gap).toBeGreaterThan(400);

    await scroller.evaluate((el) => {
      const native = Object.getOwnPropertyDescriptor(Element.prototype, "scrollTop")!;
      Object.defineProperty(el, "scrollTop", {
        configurable: true,
        get: () => el.scrollHeight - el.clientHeight + 968,
        set: (value: number) => {
          delete (el as { scrollTop?: number }).scrollTop;
          native.set!.call(el, value);
        },
      });
    });
    // Each look resizes the foot once more: the first ones may fall inside the wheel's own gesture window.
    await expect
      .poll(() => scroller.evaluate((el) => {
        const foot = el.querySelector('[data-testid="virtuoso-item-list"]')!.nextElementSibling!;
        const probe = foot.querySelector("[data-probe]");
        if (probe) probe.remove();
        else foot.appendChild(Object.assign(document.createElement("div"), { style: "height:2px" })).setAttribute("data-probe", "");
        return Math.abs(el.scrollHeight - el.scrollTop - el.clientHeight);
      }))
      .toBeLessThanOrEqual(3);
  });
});
