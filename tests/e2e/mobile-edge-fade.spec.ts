/**
 * THE PHONE'S EDGES: the title wraps, the content fades under the chrome.
 *
 *  MOBILE-CHROME-15  a long chat name takes two lines inside the row (never
 *                    more, never taller than the row), the transcript carries
 *                    an eased gradient mask that is transparent at its top,
 *                    and the pane's row paints no slab.
 *
 * Reference: the Claude iOS app, whose header and composer float as pills over
 * a transcript that fades under them.
 *
 * @covers MOBILE-CHROME-15
 */
import { test, expect } from "@playwright/test";
import { createTopic, deleteTopic, resetPaneStore } from "./helpers/api-fixtures";
import { E2E_BASE } from "./helpers/test-server";
import { hermetic } from "./fixtures/hermetic";
import { CHROME_BAR_PHONE_H } from "../../client/src/lib/selectionStyles";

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

test("MOBILE-CHROME-15 — titolo su due righe e sfumatura sotto il chrome", async ({ page }) => {
  // The drawer closed, as after a tap on a chat: the phone remembers the last
  // drawer state, and with it open the chat (and its title) sit behind the list.
  await page.addInitScript(() => localStorage.setItem("topics-mobile-drawer-collapsed", "1"));
  await page.goto(`${E2E_BASE}/topic/${topicId}`);
  const title = page.locator('[data-testid="mobile-pane-title-text"]');
  await expect(title).toHaveText(LONG_NAME);
  // On screen, not just in the DOM: the proof shot below must show the chat.
  await expect(title).toBeInViewport();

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
  // The row keeps its height: two lines fit inside it, they never push it.
  expect(m.barH).toBe(CHROME_BAR_PHONE_H);
  expect(m.h).toBeLessThanOrEqual(m.barH);
  // No slab behind the row: the mask below keeps the title legible.
  expect(m.barBg).toMatch(/transparent|rgba\(0, 0, 0, 0\)/);

  // The transcript, or the empty chat's scroller, wears the mask.
  const scroller = page.locator(".chat-under-chrome").first();
  // Waited for: the scroller of the opening is replaced by the chat's, and one gone from the page has no style at all.
  await expect(scroller).toHaveCSS("mask-image", /linear-gradient/);
  const mask = await scroller.evaluate((el) => {
    const s = getComputedStyle(el);
    return s.maskImage || s.getPropertyValue("-webkit-mask-image");
  });
  expect(mask).toContain("linear-gradient");
  expect(mask.startsWith("linear-gradient(rgba(0, 0, 0, 0)") || mask.includes("transparent")).toBe(true);

  await page.screenshot({ path: "test-results/mobile-edge-fade.png", clip: { x: 0, y: 0, width: 402, height: 240 } });
  await page.screenshot({ path: "test-results/visual-proof/mobile-edge-fade-chat-402.png" });
});

test("MOBILE-CHROME-07 — la home del telefono non ha riga in alto", async ({ page }) => {
  await page.goto(E2E_BASE);
  await expect(page.getByTestId("mobile-chrome-bar")).toBeVisible({ timeout: 20_000 });
  await expect(page.locator('[aria-label="Topics sidebar"] .sidebar-column [role="treeitem"]').first()).toBeVisible({ timeout: 20_000 });
  await expect(page.locator(".sidebar-header")).toHaveCount(0);
  await page.screenshot({ path: "test-results/visual-proof/mobile-home-402.png" });
});

test("MOBILE-CHROME-15 — sul desktop la tab-titolo sta su una riga senza crescere", async ({ browser }) => {
  // The title tab (`cell-title-tab`) is the cell's head only with the tabs at the side.
  const storageState = { cookies: [], origins: [{ origin: E2E_BASE, localStorage: [{ name: "app-settings", value: JSON.stringify({ tabsPosition: "side" }) }] }] };
  const ctx = await browser.newContext({ baseURL: E2E_BASE, viewport: { width: 1440, height: 900 }, storageState });
  try {
    const page = await ctx.newPage();
    await page.goto(`${E2E_BASE}/topic/${topicId}`);
    await expect(page.getByTestId("cell-title-tab")).toBeVisible({ timeout: 15_000 });
    const m = await page.getByTestId("cell-title-tab").evaluate((root) => {
      const label = root.querySelector<HTMLElement>('[data-testid="pane-tab-label"]');
      const card = label?.closest<HTMLElement>(".edge-lit");
      return {
        found: !!label,
        lines: label ? Math.round(label.getBoundingClientRect().height / parseFloat(getComputedStyle(label).lineHeight)) : 0,
        cardH: card ? Math.round(card.getBoundingClientRect().height) : 0,
      };
    });
    expect(m.found, "the title tab has a label").toBe(true);
    expect(m.lines, "one line, cut at the end and slid under the pointer").toBe(1);
    // TAB_BUTTON_H on the desktop: the tab does not grow with its label.
    expect(m.cardH).toBe(34);
  } finally {
    await ctx.close();
  }
});

test("MOBILE-CHROME-15: at 375px the title starts after the column button, and the transcript is gone under the header", async ({ page, request }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await page.addInitScript(() => localStorage.setItem("topics-mobile-drawer-collapsed", "1"));
  const short = (await createTopic(request, "Ok")).id;
  try {
    for (const id of [short, topicId!]) {
      await resetPaneStore(request, [id]);
      await page.goto(`${E2E_BASE}/topic/${id}`);
      const title = page.locator('[data-testid="mobile-pane-title-text"]:visible');
      await expect(title).toHaveText(id === short ? "Ok" : LONG_NAME);
      const toggle = (await page.locator('#main-content [data-testid="sidebar-reopen"]:visible').boundingBox())!;
      expect((await title.boundingBox())!.x).toBeGreaterThanOrEqual(toggle.x + toggle.width);
      // Fully transparent for the whole height of the header: no row is read through it.
      // Read until it settles: the scroller of the opening is replaced by the chat's.
      await expect.poll(() => page.locator(".chat-under-chrome:visible").first().evaluate((el) => {
        const bar = document.querySelector(".pane-chrome-bar")!.getBoundingClientRect();
        const start = parseFloat(getComputedStyle(el).getPropertyValue("--chrome-bar-h")) || 0;
        return el.getBoundingClientRect().top + start - bar.bottom;
      })).toBeGreaterThanOrEqual(0);
    }
  } finally {
    await deleteTopic(request, short);
  }
});
