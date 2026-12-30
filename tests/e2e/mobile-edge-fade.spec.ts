/**
 * THE PHONE'S EDGES: the title wraps, and nothing fades under the chrome.
 *
 *  MOBILE-CHROME-15  a long chat name takes two lines inside the row (never
 *                    more, never taller than the row); no scroller carries a
 *                    vertical mask; what scrolls goes behind the title and the
 *                    status bar, under a glass that is there only then and ends
 *                    on the foot of the row.
 *
 * It was a gradient mask until 30/12, removed everywhere. The status bar is forced (`--sat`): no headless engine has one.
 *
 * @covers MOBILE-CHROME-15
 */
import { test, expect, type APIRequestContext, type Page } from "@playwright/test";
import { createTopic, deleteTopic, resetPaneStore, seedPaneStore } from "./helpers/api-fixtures";
import { sessionKeyOf } from "./helpers/attention";
import { behindTheBar } from "./helpers/behind-bar";
import { readLabel, setTheme } from "./helpers/chrome-contrast";
import { AA_TESTO } from "./helpers/contrast";
import { seedMessage } from "./helpers/seed-messages";
import { E2E_BASE } from "./helpers/test-server";
import { hermetic } from "./fixtures/hermetic";
import { CHROME_BAR_PHONE_H } from "../../client/src/lib/selectionStyles";

hermetic(test);

const LONG_NAME = "Migrazione funzionalità Jarvis verso Topics con il nuovo flusso di revisione";
let topicId: string | null = null;

test.use({ viewport: { width: 402, height: 874 }, hasTouch: true, isMobile: true });

test.beforeAll(async ({ request }) => {
  topicId = (await createTopic(request, LONG_NAME)).id;
  const sessionKey = await sessionKeyOf(request, topicId);
  for (let i = 0; i < 20; i++) {
    await seedMessage(request, { sessionKey, role: i % 2 ? "assistant" : "user", content: i % 2 ? `Risposta ${i}.\n\n\`\`\`ts\n${`const line${i} = "ABCDEFGHIJKLMNOPQRSTUVWXYZ 0123456789";\n`.repeat(5)}\`\`\`\n\nE poi il testo che resta.` : `Domanda ${i}` });
  }
  await resetPaneStore(request, [topicId]);
});

test.afterAll(async ({ request }) => {
  await resetPaneStore(request, []);
  if (topicId) await deleteTopic(request, topicId);
});

test("MOBILE-CHROME-15 — titolo su due righe, e la riga non ha una lastra", async ({ page }) => {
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
  // No slab on the row itself: the glass is the card's, and comes in with the scroll.
  expect(m.barBg).toMatch(/transparent|rgba\(0, 0, 0, 0\)/);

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

test("MOBILE-CHROME-15: at 375px the title starts after the column button, and the first message rests whole below the header", async ({ page, request }) => {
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
    }
    await expect(page.locator("[data-index]").first()).toBeVisible({ timeout: 20_000 });
    await expect(async () => {
      const rest = await behindTheBar(page, 0);
      expect(rest.behind, "nothing behind the title at rest").toEqual([]);
      expect(rest.first, "right below it, without the room a fade needed").toBeLessThanOrEqual(40);
      expect(rest.first).toBeGreaterThanOrEqual(0);
    }).toPass({ timeout: 15_000 });
  } finally {
    await deleteTopic(request, short);
  }
});

const SAT = 47;
/** Every scroller on screen that fades its rows at the top or at the foot: there must be none. */
const verticalMasks = (page: Page) => page.evaluate(() => Array.from(document.querySelectorAll<HTMLElement>("body *"))
  .filter((el) => el.checkVisibility() && el.clientHeight > 100 && /auto|scroll|hidden/.test(getComputedStyle(el).overflowY))
  .map((el) => ({ el, mask: getComputedStyle(el).maskImage }))
  .filter(({ mask }) => mask.includes("gradient") && !/to (left|right)|(90|270)deg/.test(mask))
  .map(({ el, mask }) => `${el.dataset.testid ?? el.className} ${mask}`.slice(0, 160)));
/** The bars whose glass blurs more than 2px: a dark block behind one becomes a grey halo (CHROME-UNDER-02). */
const wideGlasses = (page: Page) => page.evaluate(() => {
  const bars: [string, string?][] = [["[data-split-card]", "::after"], [".phone-bar", "::before"], [".sidebar-drawer", "::after"], [".sidebar-float-ground"], [".board-phone-head"], [".under-chrome-column-head"], [".under-chrome-head"]];
  return bars.flatMap(([selector, pseudo]) => Array.from(document.querySelectorAll(selector)).flatMap((el) => {
    const s = getComputedStyle(el, pseudo);
    const px = Number(/blur\(([\d.]+)px\)/.exec(s.backdropFilter)?.[1] ?? 0);
    return px > 2 ? [`${selector} blurs ${px}px`] : [];
  }));
});
/** The glass over the title: how visible it is, and the box it covers. */
const glass = (page: Page) => page.evaluate(() => {
  const card = Array.from(document.querySelectorAll<HTMLElement>("[data-split-card]")).find((c) => c.checkVisibility() && c.querySelector(":scope > .pane-chrome-bar"))!;
  const s = getComputedStyle(card, "::after");
  const bar = card.querySelector(":scope > .pane-chrome-bar")!.getBoundingClientRect();
  return { opacity: Number(s.opacity), top: Math.round(card.getBoundingClientRect().top), foot: Math.round(card.getBoundingClientRect().top + parseFloat(s.height)), bar: Math.round(bar.bottom), mask: s.maskImage, blur: (s.backdropFilter || s.getPropertyValue("-webkit-backdrop-filter")).includes("blur"), seenThrough: /\/ 0?\.\d|, 0?\.\d+\)$/.test(s.backgroundColor) };
});

async function openPane(page: Page, request: APIRequestContext, pane: { id: string; type: string }): Promise<void> {
  await page.addInitScript((sat) => {
    localStorage.setItem("topics-mobile-drawer-collapsed", "1");
    const put = (): void => { if (document.documentElement) document.documentElement.style.setProperty("--sat", `${sat}px`); else requestAnimationFrame(put); };
    put();
  }, SAT);
  await page.goto("about:blank");
  if (pane.type === "chat") {
    await resetPaneStore(request, [pane.id]);
    await page.goto(`${E2E_BASE}/topic/${pane.id}`);
    await expect(page.locator("[data-index]").first()).toBeVisible({ timeout: 20_000 });
    return;
  }
  await seedPaneStore(request, () => ({
    panes: { [pane.id]: { ...pane, openedAt: Date.now() } },
    groups: { "group:default": { id: "group:default", paneIds: [pane.id], splitRatio: 1, splitAxis: "horizontal" } },
    projects: {}, groupOrder: ["group:default"], closedStack: [],
  }) as never);
  await page.goto(E2E_BASE);
  await expect(page.locator(".pane-chrome-bar:visible").first()).toBeVisible({ timeout: 20_000 });
}

for (const [name, pane] of [["chat", null], ["usage", { id: "__dashboard__", type: "dashboard" }], ["profile", { id: "__profile__", type: "profile" }]] as const) {
  test(`MOBILE-CHROME-15b: ${name}, nothing fades, and the glass is there only with something behind it`, async ({ page, request }) => {
    test.info().annotations.push({ type: "spec", description: "MOBILE-CHROME-15" });
    await page.setViewportSize({ width: 390, height: 560 });
    await openPane(page, request, pane ?? { id: topicId!, type: "chat" });
    await expect(async () => {
      const rest = await behindTheBar(page, 0);
      expect(rest.scrolled, "something to scroll").toBe(0);
      expect(rest.behind, "nothing behind the title at rest").toEqual([]);
    }).toPass({ timeout: 20_000 });
    await expect.poll(async () => (await glass(page)).opacity, { message: "at rest no glass" }).toBe(0);
    expect(await verticalMasks(page)).toEqual([]);

    // Tried again whole: a page still filling up has nothing at that height yet.
    await expect(async () => {
      let passed: string[] = [];
      for (const by of [60, 90, 120, 160, 220, 300]) {
        passed = (await behindTheBar(page, by)).behind;
        if (passed.length) break;
      }
      expect(passed, "the content passes behind the title").not.toEqual([]);
    }).toPass({ timeout: 20_000 });
    await expect.poll(async () => (await glass(page)).opacity, { message: "and the glass is there" }).toBe(1);
    const over = await glass(page);
    expect(over, "from the top of the screen to the foot of the row, on a clean edge").toMatchObject({ top: 0, foot: SAT + CHROME_BAR_PHONE_H, bar: SAT + CHROME_BAR_PHONE_H, mask: "none", blur: false, seenThrough: false });
    // What passes is painted up behind the clock too.
    const clock = await page.evaluate((sat) => {
      const scroller = document.querySelector("[data-e2e-scroller]")!;
      return scroller.getBoundingClientRect().top <= 0 && document.elementsFromPoint(innerWidth / 2, sat / 2).some((el) => scroller.contains(el));
    }, SAT);
    expect(clock, "the scroller reaches the top of the screen").toBe(true);
    expect(await verticalMasks(page)).toEqual([]);
    expect(await wideGlasses(page), "no bar spreads what passes into a halo").toEqual([]);

    await behindTheBar(page, 0);
    await expect.poll(async () => (await glass(page)).opacity, { message: "back at the top it is gone" }).toBe(0);
  });
}

for (const dark of [false, true]) {
  test(`MOBILE-CHROME-15c-${dark ? "dark" : "light"}: the title reads over code going by`, async ({ page, request }) => {
    test.info().annotations.push({ type: "spec", description: "MOBILE-CHROME-15" });
    await openPane(page, request, { id: topicId!, type: "chat" });
    await setTheme(page, dark);
    const title = page.locator('[data-testid="mobile-pane-title-text"]:visible');
    let worst = Infinity;
    for (let y = 300; y < 900; y += 60) {
      await behindTheBar(page, y);
      await expect.poll(async () => (await glass(page)).opacity).toBe(1);
      const box = (await title.boundingBox())!;
      worst = Math.min(worst, (await readLabel(page, title, box)).ratio);
    }
    console.log(`[TITLE ${dark ? "dark" : "light"}] worst ${worst.toFixed(2)}`);
    expect(worst).toBeGreaterThanOrEqual(AA_TESTO);
  });
}
