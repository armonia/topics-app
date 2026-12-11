/**
 * THE DOCUMENT NEVER SCROLLS ON THE PHONE.
 *
 * The app is a fixed shell: the page scrolls inside its columns, never the
 * document. If the document is taller than the screen, focusing a field in a
 * sheet scrolls it to bring the field into view; the fixed sheet stays, the page
 * under it jumps up and stays up after the blur (on an iPhone with the notch,
 * by exactly the notch: 62 px).
 *
 * MOBILE-DOC-01  with the notch, the document is exactly as tall as the screen
 * MOBILE-DOC-02  focusing the field of a sheet leaves window.scrollY at 0
 *
 * @covers LAYOUT-02
 */
import { test, expect, type Page } from "@playwright/test";
import { E2E_BASE } from "./helpers/test-server";
import { hermetic } from "./fixtures/hermetic";
import { openUserMenuLevel } from "./helpers/user-menu";
import { IPHONE, forceScreenShape } from "../visual/invariants";

hermetic(test);

// An iPhone 16 Pro: the screen whose notch (62 px) the page used to scroll by.
test.use({ viewport: { width: 402, height: 874 }, hasTouch: true, isMobile: true });

/** Whatever pokes out under the screen, named, so a red run says who. */
function overflow(page: Page) {
  return page.evaluate(() => {
    const se = document.scrollingElement!;
    const out = [...document.querySelectorAll("body *")]
      .filter((e) => e.getBoundingClientRect().bottom > innerHeight + 0.5 && getComputedStyle(e).position !== "fixed")
      .slice(0, 6)
      .map((e) => `${e.tagName.toLowerCase()}${e.id ? "#" + e.id : ""}.${String(e.className).slice(0, 60)} bottom=${Math.round(e.getBoundingClientRect().bottom)}`);
    return { scrollHeight: se.scrollHeight, innerHeight, out };
  });
}

test("focusing a sheet's field does not scroll the document (MOBILE-DOC-01/02)", async ({ page }) => {
  await page.goto(E2E_BASE);
  await forceScreenShape(page, IPHONE);
  // The jump can happen DURING the opening (a field focused while its sheet still
  // slides in from under the screen): watch every frame, not only the end.
  await page.evaluate(() => {
    const w = window as unknown as { __docMax: { y: number; h: number; who: string } };
    w.__docMax = { y: 0, h: 0, who: "" };
    const tick = () => {
      const se = document.scrollingElement!;
      if (scrollY > w.__docMax.y) w.__docMax.y = scrollY;
      if (se.scrollHeight - innerHeight > w.__docMax.h) {
        w.__docMax.h = se.scrollHeight - innerHeight;
        w.__docMax.who = [...document.querySelectorAll("body *")]
          .filter((e) => e.getBoundingClientRect().bottom > innerHeight + 0.5 && getComputedStyle(e).position !== "fixed")
          .slice(0, 6)
          .map((e) => `${e.tagName.toLowerCase()}${e.id ? "#" + e.id : ""}.${String(e.className).slice(0, 60)} bottom=${Math.round(e.getBoundingClientRect().bottom)}`)
          .join(" | ");
      }
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
  const sheet = await openUserMenuLevel(page, "nodes");
  const field = sheet.getByRole("textbox").first();
  await expect(field).toBeVisible();

  const before = await overflow(page);
  expect(before.scrollHeight, `document taller than the screen: ${before.out.join(" | ")}`).toBe(before.innerHeight);

  await field.focus();
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
  expect(await page.evaluate(() => window.scrollY), "the page under the sheet jumped").toBe(0);
  const seen = await page.evaluate(() => (window as unknown as { __docMax: { y: number; h: number; who: string } }).__docMax);
  expect(seen.h, `while opening, the document grew past the screen: ${seen.who}`).toBe(0);
  expect(seen.y, "while opening, the page under the sheet jumped").toBe(0);
});
