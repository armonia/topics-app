/**
 * THE COMPOSER ROW FITS THE PHONE.
 *
 *  COMPOSER-BAR-02  on a phone (402 and 375 wide) every control under the
 *                   composer stays inside the viewport, the row does not
 *                   scroll sideways, and each target is at least 44px.
 *
 * Bug seen at 402x874: in a chat WITH messages, effort XHIGH and the model chip
 * reading «Automatico · Claude Code» (now the session profile pill, model name
 * only, with the effort badge on it when it departs), the effort chip was cut off on the right
 * because the row scrolled instead of shrinking. The fixture rebuilds exactly
 * that state (iPhone safe area 62/34 included); the empty chat hid the bug.
 * The truncated name stays readable in full in the menu the chip opens.
 *
 * @covers COMPOSER-BAR-02
 */
import { test, expect, type APIRequestContext } from "@playwright/test";
import { createTopic, deleteTopic, patchTopic, resetPaneStore } from "./helpers/api-fixtures";
import { seedMessage } from "./helpers/seed-messages";
import { E2E_BASE } from "./helpers/test-server";
import { hermetic } from "./fixtures/hermetic";

hermetic(test);

const SAFE_AREA = { t: 62, b: 34 };
let topicId: string | null = null;

/** Every piece of text in the row must sit inside the box that paints it.
 *  A clipped label (overflow hidden, ellipsis) is fine; text drawn past its
 *  pill's edge is the «XHIGH cut off» bug, seen at 402 and at 1440. */
async function spilledText(row: import("@playwright/test").Locator) {
  return row.evaluate((root) => {
    const out: string[] = [];
    for (const el of [root, ...root.querySelectorAll("*")] as HTMLElement[]) {
      const own = [...el.childNodes].filter((n) => n.nodeType === Node.TEXT_NODE && n.textContent!.trim());
      if (!own.length || getComputedStyle(el).overflowX !== "visible") continue;
      const range = document.createRange();
      range.setStartBefore(own[0]);
      range.setEndAfter(own[own.length - 1]);
      const t = range.getBoundingClientRect();
      const b = el.getBoundingClientRect();
      if (t.left < b.left - 0.5 || t.right > b.right + 0.5) out.push(`${el.dataset.testid ?? el.tagName} «${el.textContent!.trim()}» text ${t.left.toFixed(1)}-${t.right.toFixed(1)} box ${b.left.toFixed(1)}-${b.right.toFixed(1)}`);
    }
    return out;
  });
}

const LONG_NAME = "Claude Opus 5 Enterprise Long Context Preview Edition";

async function sessionKeyOf(request: APIRequestContext, id: string): Promise<string> {
  const res = await request.get(`${E2E_BASE}/api/topics`, { ignoreHTTPSErrors: true });
  const { topics } = (await res.json()) as { topics: Record<string, { sessionKey: string }> };
  const key = topics[id]?.sessionKey;
  if (!key) throw new Error(`topic ${id} has no sessionKey`);
  return key;
}

test.beforeAll(async ({ request }) => {
  topicId = (await createTopic(request, `composer-row-fit-${Date.now()}`)).id;
  await patchTopic(request, topicId, { effort: "medium", provider: null, model: null });
  const sessionKey = await sessionKeyOf(request, topicId);
  await seedMessage(request, { sessionKey, role: "user", content: "Why is the effort chip cut off?" });
  await seedMessage(request, { sessionKey, role: "assistant", content: "Because the row scrolls instead of shrinking." });
  await resetPaneStore(request, [topicId]);
});

test.afterAll(async ({ request }) => {
  await resetPaneStore(request, []);
  if (topicId) await deleteTopic(request, topicId);
});

for (const [width, height] of [[402, 874], [375, 812]] as const) {
  test.describe(`${width}x${height}`, () => {
    test.use({ viewport: { width, height }, hasTouch: true, isMobile: true });

    test(`COMPOSER-BAR-02 — row fits at ${width}px with content and MEDIUM`, async ({ page }) => {
      await page.addInitScript((i) => {
        localStorage.setItem("topics-mobile-drawer-collapsed", "1");
        const apply = () => {
          const s = document.documentElement.style;
          s.setProperty("--sat", `${i.t}px`);
          s.setProperty("--sab", `${i.b}px`);
        };
        if (document.documentElement) apply();
        document.addEventListener("DOMContentLoaded", apply);
      }, SAFE_AREA);
      await page.goto(`${E2E_BASE}/topic/${topicId}`);
      const row = page.getByTestId("composer-row");
      await expect(row).toBeVisible();
      await expect(page.getByTestId("message-content-assistant")).toBeVisible();
      // MEDIUM is an override on this topic, so the pill carries it.
      await expect(row.getByTestId("session-profile-pill-effort")).toContainText(/medium/i);
      const label = row.getByTestId("session-profile-pill-label");
      // The pill names the model alone, never «Automatico · engine».
      await expect(label).not.toHaveText(/Automatico|Automatic|·/);
      const fullName = (await label.textContent())!.trim();

      // Shot first, so a red run still shows the row.
      await page.screenshot({ path: test.info().outputPath(`composer-row-${width}.png`) });
      const m = await row.evaluate((el) => {
        const vw = document.documentElement.clientWidth;
        // Every control of the row, wherever it is nested: the field and its buttons.
        const kids = [...el.querySelectorAll("button, textarea")].filter((c) => getComputedStyle(c).visibility !== "hidden").map((c) => {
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

      expect(await spilledText(row), "text spills out of its chip").toEqual([]);

      // A model name far longer than usual: the pill still
      // truncates and every sibling stays whole and on screen.
      await label.evaluate((el, name) => { el.textContent = name; }, LONG_NAME);
      const long = await row.evaluate((el) => ({
        scrolls: el.scrollWidth > el.clientWidth + 0.5,
        right: Math.max(...[...el.querySelectorAll("button, textarea")].map((c) => c.getBoundingClientRect().right)),
        vw: document.documentElement.clientWidth,
      }));
      expect(long.scrolls, "long name: row must not scroll").toBe(false);
      expect(long.right, "long name: last chip inside the viewport").toBeLessThanOrEqual(long.vw);
      expect(await spilledText(row), "long name: text spills out of its chip").toEqual([]);
      await page.screenshot({ path: test.info().outputPath(`composer-row-long-${width}.png`) });
      await page.reload();
      await expect(label).toHaveText(fullName);

      // The pill may truncate: the panel it opens on tap names the model in full.
      await row.getByTestId("session-profile-pill").tap();
      const inMenu = page.getByText(fullName, { exact: true }).and(page.locator(':not([data-testid="session-profile-pill-label"])'));
      await expect(inMenu.first()).toBeVisible();
      const nameFits = await inMenu.first().evaluate((el) => el.scrollWidth <= el.clientWidth + 0.5);
      expect(nameFits, "the panel shows the model name in full").toBe(true);
      await page.screenshot({ path: test.info().outputPath(`composer-menu-${width}.png`) });
    });
  });
}

// 768 is the tablet width the design-system gate asks a proof for: same check as 1440.
for (const [width, height] of [[768, 1024], [1440, 900]] as const) {
  test.describe(`desktop ${width}`, () => {
    test.use({ viewport: { width, height }, hasTouch: false, isMobile: false });

    test(`COMPOSER-BAR-02 — effort badge on the pill fits MEDIUM at ${width}px`, async ({ page }) => {
      await page.goto(`${E2E_BASE}/topic/${topicId}`);
      const row = page.getByTestId("composer-row");
      await expect(row.getByTestId("session-profile-pill-effort")).toContainText(/medium/i);
      await page.screenshot({ path: test.info().outputPath(`composer-row-${width}.png`) });
      expect(await spilledText(row), "text spills out of its chip").toEqual([]);
    });
  });
}
