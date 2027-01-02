/**
 * Where the board chip of a project's row sits, measured in the live DOM, and
 * the four demands on it: on the name's line, row height unchanged, nothing
 * taken from the name, no number clipped (LAYOUT-43). Under the pointer it goes
 * out where the row's circle stands (LAYOUT-46): it must not be read through it.
 */
import { expect, type Page } from "@playwright/test";

export interface ChipPlace {
  rowHeight: number;
  /** Vertical distance between the chip's centre and the name's. */
  offLine: number;
  /** How far the chip starts before the name ends. */
  overName: number;
  /** How far the chip, while it is in sight, goes past the row or under its hover commands. */
  past: number;
  /** Numbers drawn outside the chip's box. */
  clipped: number;
}

/** Where the chip of a project's row sits. Hover the row first to measure its commands. */
export async function placeOfChip(page: Page, name: string): Promise<ChipPlace> {
  return page.getByTestId(`project-board-${name}`).evaluate((el) => {
    const row = el.closest<HTMLElement>("[data-tab-state]")!;
    const chip = el.getBoundingClientRect();
    const box = row.getBoundingClientRect();
    const title = row.querySelector('[data-row-name="project"]')!.getBoundingClientRect();
    const rail = row.querySelector<HTMLElement>(".row-actions");
    const out = getComputedStyle(el).pointerEvents === "none";
    const railLeft = !out && rail && getComputedStyle(rail).position === "absolute" && getComputedStyle(rail).pointerEvents !== "none" ? rail.getBoundingClientRect().left : box.right;
    return {
      rowHeight: box.height,
      offLine: Math.abs((chip.top + chip.bottom) / 2 - (title.top + title.bottom) / 2),
      overName: title.right - chip.left,
      past: Math.max(chip.right - box.right, chip.right - railLeft),
      clipped: Array.from(el.querySelectorAll("[data-count]")).filter((n) => {
        // The second number leaves whole where the name needs its room (LAYOUT-47).
        if (n.parentElement!.getBoundingClientRect().width === 0) return false;
        const r = n.getBoundingClientRect();
        return r.left < chip.left - 0.5 || r.right > chip.right + 0.5 || n.scrollWidth > n.clientWidth + 1;
      }).length,
    };
  });
}

export function expectOnNameLine(place: ChipPlace, touch: boolean) {
  const note = JSON.stringify(place);
  expect(Math.abs(place.rowHeight - (touch ? 40 : 32)), `the row keeps its height: ${note}`).toBeLessThanOrEqual(0.5);
  expect(place.offLine, `the chip is on the name's line: ${note}`).toBeLessThanOrEqual(1.5);
  expect(place.overName, `the chip takes nothing from the name: ${note}`).toBeLessThanOrEqual(0.5);
  expect(place.past, `the chip stays in the row, clear of its commands: ${note}`).toBeLessThanOrEqual(0.5);
  expect(place.clipped, `no number is clipped: ${note}`).toBe(0);
}
