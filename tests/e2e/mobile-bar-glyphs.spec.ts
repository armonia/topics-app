/**
 * THE BOTTOM ROW'S GLYPHS, MEASURED ON THE INK — one set, one size, one line.
 *
 * Asked from a phone (09/12): the content of the bottom-row icons is not cared
 * for and not aligned. The box of every glyph was already centred
 * (MOBILE-GEOM-02); what was off is what the eye reads, the INK: two doors drew
 * a bare frame 15 wide against 20 for the others, all at lucide's bold default.
 *
 * MOBILE-GLYPH-01  the centre of each glyph's INK is the centre of its button on
 *                  both axes, within 0.5px, all five doors
 * MOBILE-GLYPH-02  the words of the five doors share one baseline, within 0.5px
 * MOBILE-GLYPH-03  one set: every stroked glyph has the same stroke width, and
 *                  every glyph's ink fills the same square (18 to 20.5 a side)
 * MOBILE-GLYPH-04  the door in front (the board's, with the board open) tints
 *                  glyph AND word with the accent, the others stay the text colour.
 *                  Not changed by this card: it guards the active state the new
 *                  glyphs must keep. The profile is left out because its face can
 *                  be a photo, which carries no text colour to compare.
 *
 * @covers LAYOUT-02
 */
import { test, expect, type Page } from "@playwright/test";
import { E2E_BASE } from "./helpers/test-server";
import { waitForLayoutSettled } from "./helpers/layout";
import { hermetic } from "./fixtures/hermetic";

hermetic(test);

test.use({ viewport: { width: 402, height: 874 }, hasTouch: true, isMobile: true });

const BAR = '[data-testid="mobile-chrome-bar"]';
const TOLERANCE = 0.5;

interface Door { id: string; scale: number | null; dx: number; dy: number; side: number; stroke: number | null; baseline: number; glyphColor: string; wordColor: string }

/** Reads every door: ink box of the glyph (SVG geometry, so the stroke is
 *  added back) or of the face, and the word's baseline via a zero-size marker. */
function readDoors(page: Page): Promise<Door[]> {
  return page.evaluate((sel) => {
    const buttons = [...document.querySelectorAll<HTMLElement>(`${sel} button`)].filter((b) => b.getBoundingClientRect().height > 30);
    return buttons.map((b) => {
      const r = b.getBoundingClientRect();
      const cx = r.left + r.width / 2;
      const cy = r.top + r.height / 2;
      const svg = b.querySelector("svg");
      let ink: { x: number; y: number; w: number }; let stroke: number | null = null; let scale: number | null = null; let glyphColor: string;
      if (svg) {
        const bb = svg.getBBox();
        const sr = svg.getBoundingClientRect();
        const k = sr.width / svg.viewBox.baseVal.width;
        scale = k;
        stroke = parseFloat(getComputedStyle(svg).strokeWidth) * k;
        ink = { x: sr.left + (bb.x + bb.width / 2) * k, y: sr.top + (bb.y + bb.height / 2) * k, w: Math.max(bb.width, bb.height) * k + stroke };
        glyphColor = getComputedStyle(svg).color;
      } else {
        const face = b.querySelector<HTMLElement>("img, span.rounded-full")!;
        const q = face.getBoundingClientRect();
        ink = { x: q.left + q.width / 2, y: q.top + q.height / 2, w: q.width };
        glyphColor = getComputedStyle(b).color;
      }
      const word = [...b.querySelectorAll<HTMLElement>("span")].find((s) => getComputedStyle(s).position === "absolute" && s.textContent?.trim())!;
      const mark = document.createElement("span");
      mark.style.cssText = "display:inline-block;width:0;height:0;vertical-align:baseline";
      word.appendChild(mark);
      const baseline = mark.getBoundingClientRect().bottom;
      mark.remove();
      return { id: b.dataset.testid ?? "", scale, dx: ink.x - cx, dy: ink.y - cy, side: ink.w, stroke, baseline, glyphColor, wordColor: getComputedStyle(word).color };
    });
  }, BAR);
}

async function open(page: Page) {
  await page.goto(E2E_BASE);
  await expect(page.locator(BAR)).toBeVisible();
  await waitForLayoutSettled(page, BAR);
}

test("MOBILE-GLYPH-01/02/03: ink centred, one baseline, one set", async ({ page }) => {
  await open(page);
  const doors = await readDoors(page);
  expect(doors).toHaveLength(5);
  for (const d of doors) {
    expect(Math.abs(d.dx), `${d.id} ink x`).toBeLessThanOrEqual(TOLERANCE);
    expect(Math.abs(d.dy), `${d.id} ink y`).toBeLessThanOrEqual(TOLERANCE);
    expect(d.side, `${d.id} ink side`).toBeGreaterThanOrEqual(18);
    expect(d.side, `${d.id} ink side`).toBeLessThanOrEqual(20.5);
  }
  const baselines = doors.map((d) => d.baseline);
  expect(Math.max(...baselines) - Math.min(...baselines)).toBeLessThanOrEqual(TOLERANCE);
  const strokes = doors.map((d) => d.stroke).filter((s): s is number => s !== null);
  expect(strokes.length).toBeGreaterThanOrEqual(4);
  expect(Math.max(...strokes) - Math.min(...strokes)).toBeLessThan(0.01);
  // The row's own stroke (BAR_GLYPH), not lucide's default 2: equal strokes alone
  // would also hold for the old bold set.
  for (const d of doors.filter((x) => x.stroke !== null)) expect(d.stroke!, `${d.id} stroke`).toBeCloseTo(1.75 * d.scale!, 2);
});

test("MOBILE-GLYPH-04: the door in front tints glyph and word alike", async ({ page }) => {
  await open(page);
  const rest = (await readDoors(page)).find((d) => d.id === "mobile-chrome-board")!;
  await page.locator('[data-testid="mobile-chrome-board"]').click();
  await expect.poll(async () => (await readDoors(page)).find((d) => d.id === "mobile-chrome-board")!.glyphColor).not.toBe(rest.glyphColor);
  const doors = await readDoors(page);
  const front = doors.find((d) => d.id === "mobile-chrome-board")!;
  expect(front.wordColor).toBe(front.glyphColor);
  // The profile is skipped: with an avatar its glyph is a photo, not a tinted stroke.
  for (const d of doors.filter((x) => x.id !== front.id && x.id !== "mobile-chrome-profile")) expect(d.glyphColor).toBe(rest.glyphColor);
});
