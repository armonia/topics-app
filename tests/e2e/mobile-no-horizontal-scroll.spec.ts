/**
 * THE PHONE NEVER SCROLLS SIDEWAYS.
 *
 * Asked on 09/12 from an iPhone 16 Pro (402 wide): one view panned left and
 * right under the finger. A page wider than the glass is always a bug: the
 * things that are meant to be wider (a long code line, the board's columns)
 * scroll inside their own box, never the page.
 *
 * Each main view of the phone is opened at 375 (the narrowest iPhone in use)
 * and 402, and two numbers are read from the DOM: the document's
 * `scrollWidth` against its `clientWidth`, and the right edge of every
 * scrolling ancestor of the visible content. A chat with a 400-character code
 * line is part of the set: there the `pre` scrolls, the page does not.
 *
 * @covers MOBILE-CHROME-13
 */
import { test, expect, type Page } from "@playwright/test";
import { createTopic, deleteTopic, resetPaneStore } from "./helpers/api-fixtures";
import { seedMessage } from "./helpers/seed-messages";
import { E2E_BASE } from "./helpers/test-server";
import { hermetic } from "./fixtures/hermetic";

hermetic(test);

const BASE = E2E_BASE;
const WIDTHS = [375, 402];
const LONG_LINE = `const wide = "${"x".repeat(400)}";`;
/** A URL with no place to break: the other way a message widens a column. */
const LONG_URL = `https://example.com/${"segment-".repeat(40)}end`;

let topicId = "";

test.beforeAll(async ({ request }) => {
  const topic = await createTopic(request, "Telefono senza scroll orizzontale", { projectPath: process.cwd() });
  topicId = topic.id;
  const res = await request.get(`${BASE}/api/topics`, { ignoreHTTPSErrors: true });
  const { topics } = (await res.json()) as { topics: Record<string, { id: string; sessionKey: string }> };
  const sessionKey = Object.values(topics).find((t) => t.id === topicId)?.sessionKey ?? "";
  expect(sessionKey).toBeTruthy();
  await seedMessage(request, { sessionKey, role: "user", content: "mostrami una riga lunga" });
  await seedMessage(request, { sessionKey, role: "assistant", content: `Il link: ${LONG_URL}` });
  await seedMessage(request, { sessionKey, role: "assistant", content: `Eccola:\n\n\`\`\`ts\n${LONG_LINE}\n\`\`\`\n` });
});

test.afterAll(async ({ request }) => {
  await resetPaneStore(request, []);
  if (topicId) await deleteTopic(request, topicId);
});

/** Boxes that are MEANT to scroll sideways on a phone: a code block, the
 *  board's columns, toolbar and filter chips, the composer's control rows. Anything else that
 *  can scroll sideways is a culprit. */
const DECLARED_SCROLLERS = ["kanban-columns-row", "board-toolbar", "composer-controls", "board-origin-filters", "board-composer-chips"];

/** Every box that scrolls sideways and is not declared, with its overflow.
 *  `html`, `body` and `#root` are `overflow: hidden`, so the document's own
 *  `scrollWidth` never grows: the overflow shows up on an inner scroller. */
async function overflow(page: Page) {
  return page.evaluate((declared) => {
    const root = document.documentElement;
    const width = root.clientWidth;
    const culprits = Array.from(document.querySelectorAll("body *"))
      .filter((e) => {
        const s = getComputedStyle(e);
        if (s.overflowX !== "auto" && s.overflowX !== "scroll") return false;
        if (e.scrollWidth <= e.clientWidth + 1) return false;
        if (e.tagName === "PRE" || e.parentElement?.tagName === "PRE" || e.querySelector(":scope > pre")) return false;
        return !declared.some((id) => e.closest(`[data-testid="${id}"]`));
      })
      .map((e) => `${e.tagName.toLowerCase()}[${e.getAttribute("data-testid") ?? ""}].${String(e.className).slice(0, 60)} ${e.scrollWidth}/${e.clientWidth}`);
    return { scrollWidth: root.scrollWidth, bodyScrollWidth: document.body.scrollWidth, width, culprits };
  }, DECLARED_SCROLLERS);
}

async function expectNoSideScroll(page: Page, view: string): Promise<void> {
  // Polled, not slept: lazy panes settle at their own pace, and the reading
  // that counts is the one after they have.
  await expect
    .poll(async () => {
      const o = await overflow(page);
      const fits = o.scrollWidth <= o.width && o.bodyScrollWidth <= o.width && o.culprits.length === 0;
      return fits ? "fits" : JSON.stringify(o);
    }, { message: `${view}: the page must not be wider than the glass` })
    .toBe("fits");
}

for (const width of WIDTHS) {
  test.describe(`phone at ${width}`, () => {
    test.use({ viewport: { width, height: 874 } });

    test.beforeEach(async ({ request }) => {
      await resetPaneStore(request, [topicId]);
    });

    test("no main view scrolls sideways", async ({ page }) => {
      await page.goto(BASE);
      await expect(page.getByTestId("mobile-chrome-bar")).toBeVisible();
      await expectNoSideScroll(page, "home");

      await page.goto(`${BASE}/tab/chat/${topicId}`);
      await expect(page.getByText("mostrami una riga lunga")).toBeVisible();
      await expectNoSideScroll(page, "chat");

      for (const [view, door] of [
        ["task", "mobile-chrome-board"],
        ["waiting", "mobile-chrome-waiting"],
        ["search", "mobile-chrome-search"],
        ["profile", "mobile-chrome-profile"],
      ] as const) {
        await page.goto(BASE);
        await page.getByTestId(door).tap();
        await expectNoSideScroll(page, view);
      }

      await page.goto(`${BASE}/tab/project/${encodeURIComponent(process.cwd())}`);
      await expectNoSideScroll(page, "project");

      await page.goto(BASE);
      await expect(page.getByTestId("mobile-chrome-bar")).toBeVisible();
      await page.keyboard.press("Control+,");
      // On the phone the title sheet IS the user menu (useTopicsMenu): ⌘, opens it.
      await expect(page.getByTestId("sidebar-topics-menu-panel")).toBeVisible();
      await expectNoSideScroll(page, "settings");
    });

    test("the notices above the bar float, one bar step from the edges and the bar", async ({ page }) => {
      const sockets: { send(m: string): void }[] = [];
      await page.routeWebSocket(/\/ws/, (ws) => { ws.connectToServer(); sockets.push(ws); });
      await page.goto(BASE);
      await expect(page.getByTestId("mobile-chrome-bar")).toBeVisible();
      await expect.poll(() => sockets.length).toBeGreaterThan(0);
      for (const ws of sockets) {
        ws.send(JSON.stringify({ type: "provider:hold", untilMs: Date.now() + 3 * 3600e3, window: "five_hour", reason: "e2e", sinceMs: Date.now() }));
      }
      const card = page.getByTestId("provider-hold-notice");
      await expect(card).toBeVisible();
      const g = await page.evaluate(() => {
        const band = document.querySelector('[data-testid="mobile-transport-band"]')!;
        const c = document.querySelector('[data-testid="provider-hold-notice"]')!.getBoundingClientRect();
        const firstButton = document.querySelector('[data-testid="mobile-chrome-bar"] button')!.getBoundingClientRect();
        return {
          bandBg: getComputedStyle(band).backgroundColor,
          bandBorder: getComputedStyle(band).borderTopWidth,
          left: c.left, right: window.innerWidth - c.right, gapToBar: firstButton.top - c.bottom,
          cardBg: getComputedStyle(document.querySelector('[data-testid="provider-hold-notice"]')!).backgroundColor,
        };
      });
      // No slab behind the cards: the band itself paints nothing.
      expect(g.bandBg).toBe("rgba(0, 0, 0, 0)");
      expect(g.bandBorder).toBe("0px");
      // The card carries its own ground instead.
      expect(g.cardBg).not.toBe("rgba(0, 0, 0, 0)");
      expect(Math.round(g.left)).toBe(6);
      expect(Math.round(g.right)).toBe(6);
      expect(Math.round(g.gapToBar)).toBe(6);
      const h = await card.evaluate((e) => e.getBoundingClientRect().height);
      expect(h).toBeGreaterThanOrEqual(44);
    });

    test("the project pause box answers a finger: 44-tall choices, text that wraps", async ({ page }) => {
      await page.route(/\/api\/projects\/([^/]+)\/quota\/pause/, (r) => {
        const id = decodeURIComponent(r.request().url().match(/projects\/([^/]+)\/quota/)![1]);
        return r.fulfill({ json: { projectId: id, paused: true, reason: "limit", limit: 1000, points24h: 1040, measureUnit: "points" } });
      });
      await page.goto(`${BASE}/tab/chat/${topicId}`);
      const strip = page.getByTestId("project-pause-strip-chat");
      await expect(strip).toBeVisible();
      // What happened, then when it starts again on its own: the line the old
      // box did not have.
      await expect(strip.getByTestId("project-pause-when")).toContainText(/reset|Riparte|again/i);
      for (const id of ["project-pause-continue", "project-pause-extend-20", "project-pause-hold"]) {
        const b = await page.getByTestId(id).boundingBox();
        expect(b!.height, id).toBeGreaterThanOrEqual(44);
        expect(b!.x + b!.width, id).toBeLessThanOrEqual(width);
      }
      const box = await strip.boundingBox();
      expect(box!.x + box!.width).toBeLessThanOrEqual(width);
      await expectNoSideScroll(page, "pause box");
    });

    test("a long code line scrolls inside its block, not the page", async ({ page }) => {
      await page.goto(`${BASE}/tab/chat/${topicId}`);
      const pre = page.locator("pre").filter({ hasText: "xxxxxxxx" }).first();
      await expect(pre).toBeVisible();
      await expectNoSideScroll(page, "code chat");
      const box = await pre.evaluate((e) => {
        // The block itself, or the code wrapper right around it: never the
        // transcript, whose overflow-y: auto also computes overflow-x: auto.
        for (const el of [e as HTMLElement, e.parentElement]) {
          if (!el) continue;
          const s = getComputedStyle(el);
          if ((s.overflowX === "auto" || s.overflowX === "scroll") && el.scrollWidth > el.clientWidth) {
            return { scrolls: true, right: el.getBoundingClientRect().right };
          }
        }
        return { scrolls: false, right: e.getBoundingClientRect().right };
      });
      expect(box.scrolls, "the code block must scroll on its own").toBe(true);
      expect(box.right).toBeLessThanOrEqual(width);
    });
  });
}
