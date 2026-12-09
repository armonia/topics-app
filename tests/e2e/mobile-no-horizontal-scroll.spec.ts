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

let topicId = "";

test.beforeAll(async ({ request }) => {
  const topic = await createTopic(request, "Telefono senza scroll orizzontale", { projectPath: process.cwd() });
  topicId = topic.id;
  const res = await request.get(`${BASE}/api/topics`, { ignoreHTTPSErrors: true });
  const { topics } = (await res.json()) as { topics: Record<string, { id: string; sessionKey: string }> };
  const sessionKey = Object.values(topics).find((t) => t.id === topicId)?.sessionKey ?? "";
  expect(sessionKey).toBeTruthy();
  await seedMessage(request, { sessionKey, role: "user", content: "mostrami una riga lunga" });
  await seedMessage(request, { sessionKey, role: "assistant", content: `Eccola:\n\n\`\`\`ts\n${LONG_LINE}\n\`\`\`\n` });
});

test.afterAll(async ({ request }) => {
  await resetPaneStore(request, []);
  if (topicId) await deleteTopic(request, topicId);
});

/** How far the page reaches past the glass, and which element does it. */
async function overflow(page: Page) {
  return page.evaluate(() => {
    const root = document.documentElement;
    const width = root.clientWidth;
    const culprits = Array.from(document.querySelectorAll("body *"))
      .filter((e) => {
        const s = getComputedStyle(e);
        // A box that is allowed to scroll sideways on its own is fine, the page is not.
        return (s.overflowX === "auto" || s.overflowX === "scroll") && e.clientWidth > width;
      })
      .map((e) => `${e.tagName.toLowerCase()}[${e.getAttribute("data-testid") ?? ""}] ${e.clientWidth}`);
    return { scrollWidth: root.scrollWidth, bodyScrollWidth: document.body.scrollWidth, width, culprits };
  });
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
      await expect(page.getByTestId("settings-panel")).toBeVisible();
      await expectNoSideScroll(page, "settings");
    });

    test("a long code line scrolls inside its block, not the page", async ({ page }) => {
      await page.goto(`${BASE}/tab/chat/${topicId}`);
      const pre = page.locator("pre").filter({ hasText: "xxxxxxxx" }).first();
      await expect(pre).toBeVisible();
      await expectNoSideScroll(page, "code chat");
      const box = await pre.evaluate((e) => {
        // The block itself, or the nearest ancestor, is the one that scrolls.
        let el: HTMLElement | null = e as HTMLElement;
        while (el && el !== document.body) {
          const s = getComputedStyle(el);
          if ((s.overflowX === "auto" || s.overflowX === "scroll") && el.scrollWidth > el.clientWidth) {
            const r = el.getBoundingClientRect();
            return { scrolls: true, right: r.right };
          }
          el = el.parentElement;
        }
        return { scrolls: false, right: e.getBoundingClientRect().right };
      });
      expect(box.scrolls, "the code block must scroll on its own").toBe(true);
      expect(box.right).toBeLessThanOrEqual(width);
    });
  });
}
