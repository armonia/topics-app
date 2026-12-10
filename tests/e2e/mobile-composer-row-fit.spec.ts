/**
 * THE COMPOSER ROW FITS THE PHONE.
 *
 *  COMPOSER-BAR-02  on a phone (402 and 375 wide) every control under the
 *                   composer stays inside the viewport, the row does not
 *                   scroll sideways, and each target is at least 44px.
 *
 * Bug seen at 402x874: the effort chip (XHIGH) was cut off on the right because
 * the row scrolled instead of shrinking. Now the model chip truncates its label.
 *
 * @covers COMPOSER-BAR-02
 */
import { test, expect } from "@playwright/test";
import { createTopic, deleteTopic, resetPaneStore } from "./helpers/api-fixtures";
import { E2E_BASE } from "./helpers/test-server";
import { hermetic } from "./fixtures/hermetic";

hermetic(test);

let topicId: string | null = null;

test.beforeAll(async ({ request }) => {
  topicId = (await createTopic(request, `composer-row-fit-${Date.now()}`)).id;
  await resetPaneStore(request, [topicId]);
});

test.afterAll(async ({ request }) => {
  await resetPaneStore(request, []);
  if (topicId) await deleteTopic(request, topicId);
});

for (const [width, height] of [[402, 874], [375, 812]] as const) {
  test.describe(`${width}x${height}`, () => {
    test.use({ viewport: { width, height }, hasTouch: true, isMobile: true });

    test(`COMPOSER-BAR-02 — row fits at ${width}px`, async ({ page }) => {
      await page.addInitScript(() => localStorage.setItem("topics-mobile-drawer-collapsed", "1"));
      await page.goto(`${E2E_BASE}/topic/${topicId}`);
      const row = page.getByTestId("composer-controls");
      await expect(row).toBeVisible();
      await expect(row.getByTestId("session-effort-badge")).toBeVisible();

      // Shot first, so a red run still shows the row.
      await page.screenshot({ path: test.info().outputPath(`composer-row-${width}.png`) });
      const m = await row.evaluate((el) => {
        const vw = document.documentElement.clientWidth;
        const kids = [...el.children].map((c) => {
          const r = c.getBoundingClientRect();
          return { id: (c as HTMLElement).dataset.testid ?? c.tagName, left: r.left, right: r.right, w: r.width, h: r.height };
        });
        return { vw, gap: getComputedStyle(el).columnGap, scrolls: el.scrollWidth > el.clientWidth + 0.5, page: document.documentElement.scrollWidth > vw, kids };
      });

      expect(m.scrolls, "row must not scroll sideways").toBe(false);
      expect(m.page, "page must not scroll sideways").toBe(false);
      expect(m.gap, "touch gap between chips").toBe("6px");
      const visible = m.kids.filter((k) => k.w > 0);
      for (let i = 1; i < visible.length; i++) {
        expect(visible[i].left, `${visible[i].id} overlaps ${visible[i - 1].id}`).toBeGreaterThanOrEqual(visible[i - 1].right - 0.5);
      }
      for (const k of m.kids) {
        expect(k.left, `${k.id} left edge`).toBeGreaterThanOrEqual(0);
        expect(k.right, `${k.id} right edge`).toBeLessThanOrEqual(m.vw);
        expect(k.w, `${k.id} width`).toBeGreaterThanOrEqual(44);
        expect(k.h, `${k.id} height`).toBeGreaterThanOrEqual(44);
      }
    });
  });
}
