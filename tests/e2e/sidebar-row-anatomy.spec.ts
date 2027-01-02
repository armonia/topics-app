/**
 * A ROW OF THE COLUMN HAS ONE SHAPE, measured: every row is as tall as the others, the sign stands on its name's
 * middle, pills and time on the row's own, the arrows stand in one column, the
 * name keeps sixteen letters, one row says one state, and its two lines slide
 * together from any point of it.
 *
 * @covers LAYOUT-26, LAYOUT-46, LAYOUT-47, LAYOUT-48, TEXTSCROLL-01
 */
import { expect, test, type Locator, type Page } from "@playwright/test";
import { hermetic } from "./fixtures/hermetic";
import { dropRowScene, openRowScene, PHOTOS, RECIPES, ROWS, seedRowScene, SHOP, STUDIO, type RowScene } from "./helpers/row-scene";

hermetic(test);
test.describe.configure({ mode: "serial", timeout: 180_000 });
let scene: RowScene;
test.beforeAll(async ({ request }) => { scene = await seedRowScene(request); });
test.afterAll(async ({ request }) => { if (scene) await dropRowScene(request, scene); });

const row = (page: Page, name: string) => page.getByRole("treeitem", { name, exact: true });

async function unfoldFamily(page: Page): Promise<void> {
  const arrow = row(page, ROWS.family).getByTestId("subagents-accordion");
  await expect(arrow).toBeVisible({ timeout: 20_000 });
  if ((await arrow.getAttribute("aria-expanded")) !== "true") await arrow.click();
  await expect(page.getByTestId("topic-card-row").first()).toBeVisible();
  await page.mouse.move(700, 700);
}

/** Every row drawn, with the boxes that make its anatomy. */
const anatomy = (page: Page) => page.evaluate(() => {
  const mid = (el: Element) => { const r = el.getBoundingClientRect(); return (r.top + r.bottom) / 2; };
  // The words, not their boxes: a truncating line pads its own box for the descenders.
  const words = (el: Element) => { const range = document.createRange(); range.selectNodeContents(el); return range.getBoundingClientRect(); };
  /** Wrapped under the one line the end of a row shows. */
  const hidden = (x: Element, end: Element) => x.getBoundingClientRect().top >= end.getBoundingClientRect().bottom - 2;
  return [...document.querySelectorAll('[aria-label="Topics sidebar"] .row-card:has(> .row-end)')].map((el) => {
    const name = el.querySelector("[data-row-name]")!;
    const arrow = el.querySelector("[data-fold-arrow] svg")?.getBoundingClientRect();
    const sign = el.querySelector(".state-sign:not([data-quiet])")?.getBoundingClientRect();
    const end = el.querySelector(".row-end")!;
    const time = end.querySelector(".row-end-time");
    const lines = [name, ...el.querySelectorAll(".row-second")];
    const nameEnd = Math.min(words(name).right, name.getBoundingClientRect().right);
    const box = el.getBoundingClientRect();
    return {
      name: name.textContent ?? "", middle: mid(el),
      // The height that is drawn: inside an open project a row also owns a transparent edge above and below.
      height: box.height - 2 * (parseFloat(getComputedStyle(el).getPropertyValue("--row-hair")) || 0),
      tile: el.closest("[data-pinned-tile]") !== null,
      off: [...el.querySelectorAll(":scope > .row-counts, :scope > .row-end, .row-end > *")]
        // A time that left the row for want of room has no box, or lies on the line the row hides.
        .filter((x) => x.getClientRects().length > 0 && x.getBoundingClientRect().top < box.bottom && !hidden(x, end))
        // With two lines the pills and the time stand on the name's (LAYOUT-51): half a pixel is the letters' own.
        .map((x) => (el.querySelector(".row-second") ? Math.max(0, Math.abs(mid(x) - mid(name)) - 0.75) : Math.abs(mid(x) - mid(el)))),
      signOff: sign ? Math.abs((sign.top + sign.bottom) / 2 - mid(name)) : 0,
      // A row may repeat, quietly, how many work under it.
      signs: el.querySelectorAll(".state-sign:not([data-quiet])").length,
      arrow: arrow && { left: arrow.left - 0, width: arrow.width },
      sign: sign && sign.left + sign.width / 2,
      timed: time !== null && time.getClientRects().length > 0 && !hidden(time, end),
      cut: name.scrollWidth > name.clientWidth + 1,
      gap: sign ? sign.left - nameEnd : null,
      endRight: end.getBoundingClientRect().right,
      above: Math.min(...lines.map((l) => words(l).top)) - box.top,
      below: box.bottom - Math.max(...lines.map((l) => words(l).bottom)),
      state: (end as HTMLElement).dataset.rowState,
    };
  });
});

/** The letters of a name that are read, the dots taken off; all of them when it is whole. */
const lettersRead = (l: Locator) => l.locator("[data-row-name]").first().evaluate((el) => {
  const whole = el.cloneNode(true) as HTMLElement;
  whole.style.cssText = "position:fixed;left:0;top:0;width:max-content;max-width:none;overflow:visible;visibility:hidden";
  el.parentElement!.append(whole);
  const text = whole.firstChild as Text;
  const upTo = (n: number) => { const range = document.createRange(); range.setStart(text, 0); range.setEnd(text, n); return range.getBoundingClientRect().width; };
  const room = el.getBoundingClientRect().width;
  const dots = parseFloat(getComputedStyle(el).fontSize) * 0.8;
  let n = text.length;
  if (upTo(n) > room + 0.5) while (n > 0 && upTo(n) > room - dots) n -= 1;
  const length = text.length;
  whole.remove();
  return { n, length };
});

for (const view of [
  { name: "the column at 256", width: 1440, height: 900, touch: false },
  { name: "a tablet at 834", width: 834, height: 1194, touch: true },
  { name: "the phone at 390", width: 390, height: 844, touch: true },
]) {
  test(`one shape on every row (${view.name})`, async ({ browser, request }) => {
    const context = await browser.newContext({ viewport: { width: view.width, height: view.height }, hasTouch: view.touch, isMobile: view.touch, colorScheme: "dark" });
    const page = await context.newPage();
    try {
      await openRowScene(page, request, scene);
      await unfoldFamily(page);
      const rows = await anatomy(page);
      expect(rows.length).toBeGreaterThan(12);
      // ONE HEIGHT for every row, whatever it is and however many lines it says (LAYOUT-47).
      const tall = view.touch ? 40 : 32;
      expect(rows.filter((r) => !r.tile && Math.abs(r.height - tall) > 0.5).map((r) => `«${r.name}» ${r.height}px`), `rows that are not ${tall}px`).toEqual([]);
      for (const r of rows) {
        for (const off of r.off) expect(off, `«${r.name}»: something is off the middle of its row`).toBeLessThan(0.1);
        expect(r.signOff, `«${r.name}»: the sign is off the middle of its name`).toBeLessThanOrEqual(0.6);
        expect(Math.abs(r.above - r.below), `«${r.name}»: the air above and below its text`).toBeLessThanOrEqual(2);
        expect(r.signs, `«${r.name}» says more than one state`).toBeLessThanOrEqual(1);
      }
      // The name wins: none loses a letter while a time is still in its row.
      expect(rows.filter((r) => r.cut && r.timed).map((r) => r.name), "cut beside a time").toEqual([]);
      // One column for the arrows of the projects and of their rows, one size.
      const arrows = rows.filter((r) => r.arrow).map((r) => r.arrow!);
      expect(arrows.length).toBeGreaterThanOrEqual(6);
      expect(new Set(arrows.map((a) => a.width.toFixed(1))).size).toBe(1);
      expect(Math.max(...arrows.map((a) => a.left)) - Math.min(...arrows.map((a) => a.left))).toBeLessThan(0.1);
      // The times finish on one line (`right` differs by the card's own edge), and a sign stands one step after its name,
      // however long it is.
      const inShop = rows.filter((r) => r.state && r.timed && !([SHOP, STUDIO, RECIPES, PHOTOS] as string[]).includes(r.name));
      expect(inShop.length).toBeGreaterThan(1);
      expect(Math.max(...inShop.map((r) => r.endRight)) - Math.min(...inShop.map((r) => r.endRight))).toBeLessThan(0.1);
      for (const r of rows) if (r.gap !== null) expect(Math.abs(r.gap - 6), `«${r.name}»: from the name to its sign`).toBeLessThan(0.6);
      // The name first: sixteen letters whatever the row counts. Linux draws with a wider font than any device the app runs on.
      const linux = await page.evaluate(() => /Linux/.test(navigator.platform));
      for (const name of Object.values(ROWS)) {
        const { n, length } = await lettersRead(row(page, name));
        expect(n, `«${name}» keeps ${n} letters`).toBeGreaterThanOrEqual(Math.min(linux ? 14 : 16, length));
      }
      // The states, in words a screen reader has too.
      await expect(row(page, ROWS.asks)).toHaveAttribute("data-row-state", "needs-you");
      await expect(row(page, ROWS.asks).getByTestId("row-ask")).toContainText("Ti chiede: mostro i prezzi");
      await expect(row(page, ROWS.failed)).toHaveAttribute("data-row-state", "error");
      await expect(row(page, ROWS.both)).toHaveAttribute("data-row-state", "needs-you");
      await expect(row(page, ROWS.both).getByTestId("row-working"), "it asks, and goes on").toBeVisible();
      await expect(row(page, ROWS.unread)).toHaveAttribute("data-row-state", "unread");
      await expect(row(page, ROWS.still)).toHaveAttribute("data-row-state", "still");
      // With a finger no command is in sight on a row at rest.
      if (view.touch) await expect(row(page, ROWS.unread).locator(".row-actions")).toBeHidden();
    } finally { await context.close(); }
  });
}

/** What one look at a phone holds: a coloured row may take two lines, and the quiet ones pay for it. */
test("a phone shows sixteen whole rows of the scene above its bar", async ({ browser, request }) => {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  const page = await context.newPage();
  try {
    await openRowScene(page, request, scene);
    const arrow = page.getByRole("treeitem", { name: ROWS.family, exact: true }).getByTestId("subagents-accordion");
    if ((await arrow.getAttribute("aria-expanded")) !== "true") await arrow.click();
    const count = async () => {
      const seen = await page.evaluate(() => {
        const bar = Math.min(...[...document.querySelectorAll('[data-testid="mobile-chrome-bar"] button')].map((b) => b.getBoundingClientRect().top));
        const rows = [...document.querySelectorAll<HTMLElement>("[data-sidebar] .row-card:not(.nav-tile)")].map((r) => r.getBoundingClientRect()).filter((r) => r.height > 0);
        return { whole: rows.filter((r) => r.top >= 0 && r.bottom <= bar).length, bar, bottoms: rows.map((r) => Math.round(r.bottom)), first: Math.round(rows[0]?.top ?? -1), doors: [...document.querySelectorAll(".nav-tile")].map((t) => { const b = t.getBoundingClientRect(); return [Math.round(b.top), Math.round(b.bottom)]; }) };
      });
      console.info(JSON.stringify(seen));
      return seen.whole;
    };
    await expect.poll(count, { timeout: 20_000 }).toBeGreaterThanOrEqual(16);
  } finally { await context.close(); }
});

test("the two lines of a row slide together from any point of it", async ({ browser, request }) => {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, colorScheme: "dark", reducedMotion: "no-preference" });
  const page = await context.newPage();
  try {
    await openRowScene(page, request, scene);
    const target = row(page, ROWS.failed);
    await expect(target).toBeVisible({ timeout: 20_000 });
    for (const point of ["[data-row-name]", '[data-testid="row-fail"]', ".state-sign"]) {
      const box = (await target.locator(point).first().boundingBox())!;
      const seen = target.evaluate((el) => new Promise<{ started: number[]; apart: number }>((done) => {
        const lines = [...el.querySelectorAll('[data-row-name], [data-testid="row-fail"]')] as HTMLElement[];
        const first: (number | null)[] = lines.map(() => null);
        const begun = performance.now();
        const at: { t: number; x: number[] }[] = [];
        const look = (t: number) => {
          lines.forEach((l, i) => { if (first[i] === null && l.scrollLeft > 0) first[i] = t; });
          if (first.every((f) => f !== null)) at.push({ t, x: lines.map((l) => l.scrollLeft) });
          if (at.length > 20 || performance.now() - begun > 4000) {
            // While neither has reached its own end, the two are at the same place in every frame.
            const ends = lines.map((l) => l.scrollWidth - l.clientWidth);
            const going = at.filter((s) => s.x.every((x, i) => x < ends[i]! - 1));
            done({ started: first.map((f) => f ?? -1), apart: going.length ? Math.max(...going.map((s) => Math.abs(s.x[0]! - s.x[1]!))) : -1 });
          } else requestAnimationFrame(look);
        };
        requestAnimationFrame(look);
      }));
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      const { started, apart } = await seen;
      expect(Math.abs(started[0]! - started[1]!), `from ${point}: ${JSON.stringify(started)}`).toBeLessThan(40);
      expect(apart, `from ${point}: the two lines in one frame`).toBeGreaterThanOrEqual(0);
      expect(apart, `from ${point}: the two lines in one frame`).toBeLessThan(3);
      await page.mouse.move(900, 700);
      await expect(target.locator("[data-text-scroll]")).toHaveCount(0, { timeout: 3_000 });
    }
  } finally { await context.close(); }
});
