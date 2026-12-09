/**
 * THE PHONE'S EDGES: the title wraps, the content fades under the chrome.
 *
 *  MOBILE-CHROME-13  a long chat name takes two lines inside the row (never
 *                    more, never taller than the row), the transcript carries
 *                    an eased gradient mask that is transparent at its top,
 *                    and the pane's row paints no slab.
 *
 * Reference: the Claude iOS app, whose header and composer float as pills over
 * a transcript that fades under them.
 *
 * @covers MOBILE-CHROME-13
 */
import { test, expect } from "@playwright/test";
import { createTopic, deleteTopic, resetPaneStore } from "./helpers/api-fixtures";
import { E2E_BASE } from "./helpers/test-server";
import { hermetic } from "./fixtures/hermetic";

hermetic(test);

const LONG_NAME = "Migrazione funzionalità Jarvis verso Topics con il nuovo flusso di revisione";
let topicId: string | null = null;

test.use({ viewport: { width: 402, height: 874 }, hasTouch: true, isMobile: true });

test.beforeAll(async ({ request }) => {
  topicId = (await createTopic(request, LONG_NAME)).id;
  await resetPaneStore(request, [topicId]);
});

test.afterAll(async ({ request }) => {
  await resetPaneStore(request, []);
  if (topicId) await deleteTopic(request, topicId);
});

test("MOBILE-CHROME-13 — titolo su due righe e sfumatura sotto il chrome", async ({ page }) => {
  await page.goto(`${E2E_BASE}topic/${topicId}`);
  const title = page.locator('[data-testid="mobile-pane-title-text"]');
  await expect(title).toHaveText(LONG_NAME);

  const m = await title.evaluate((el) => {
    const s = getComputedStyle(el);
    const bar = el.closest(".pane-chrome-bar") as HTMLElement;
    const lh = parseFloat(s.lineHeight);
    return {
      h: el.getBoundingClientRect().height,
      lh,
      clamp: s.webkitLineClamp || s.getPropertyValue("line-clamp"),
      barH: bar.getBoundingClientRect().height,
      barBg: getComputedStyle(bar).backgroundColor,
    };
  });
  // Two lines, not one truncated and not three.
  expect(Math.round(m.h / m.lh)).toBe(2);
  expect(String(m.clamp)).toBe("2");
  expect(m.h).toBeLessThanOrEqual(m.barH);
  // No slab behind the row: the mask below keeps the title legible.
  expect(m.barBg).toMatch(/transparent|rgba\(0, 0, 0, 0\)/);

  // The transcript, or the empty chat's scroller, wears the mask.
  const scroller = page.locator(".chat-under-chrome").first();
  await expect(scroller).toBeAttached();
  const mask = await scroller.evaluate((el) => {
    const s = getComputedStyle(el);
    return s.maskImage || s.getPropertyValue("-webkit-mask-image");
  });
  expect(mask).toContain("linear-gradient");
  expect(mask.startsWith("linear-gradient(rgba(0, 0, 0, 0)") || mask.includes("transparent")).toBe(true);

  await page.screenshot({ path: "test-results/mobile-edge-fade.png", clip: { x: 0, y: 0, width: 402, height: 240 } });
});
