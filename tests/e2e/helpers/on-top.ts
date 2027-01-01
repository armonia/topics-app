/** Who is drawn on top, asked of the page point by point. */
import type { Page } from "@playwright/test";

/**
 * How much of each visible element of `selector` answers for itself, from 0 to 1: a grid of points inside its box, and
 * who is hit there. Less than 1 is something lying over it, or its own part cut away.
 */
export const ownShare = (page: Page, selector: string): Promise<number[]> => page.evaluate((sel) => {
  const STEPS = 12;
  return Array.from(document.querySelectorAll(sel)).flatMap((el) => {
    const box = el.getBoundingClientRect();
    if (box.width < 1 || box.height < 1) return [];
    let own = 0;
    for (let i = 0; i < STEPS; i++) for (let j = 0; j < STEPS; j++) {
      // From two points inside the edge: a rounded corner is nobody's.
      const hit = document.elementFromPoint(box.left + 2 + ((box.width - 4) * (i + 0.5)) / STEPS, box.top + 2 + ((box.height - 4) * (j + 0.5)) / STEPS);
      if (hit && el.contains(hit)) own += 1;
    }
    return [Math.round((own / STEPS ** 2) * 100) / 100];
  });
}, selector);
