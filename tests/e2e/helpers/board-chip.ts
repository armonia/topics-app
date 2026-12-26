/**
 * Where the board chip of a project's row sits, measured in the live DOM, and
 * the four demands on it: on the name's line, row height unchanged, nothing
 * taken from the name, no number clipped (LAYOUT-43).
 */
import { expect, type Page } from "@playwright/test";

export interface ChipPlace {
  rowHeight: number;
  /** Vertical distance between the chip's centre and the name's. */
  offLine: number;
  /** How far the chip starts before the name and its arrow end. */
  overName: number;
  /** How far the chip goes past the row or under its hover commands. */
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
    const chevron = row.querySelector('[data-testid^="project-chevron-"]')!.getBoundingClientRect();
    const rail = row.querySelector<HTMLElement>(".row-actions");
    const railLeft = rail && getComputedStyle(rail).position === "absolute" && rail.offsetWidth > 0 ? rail.getBoundingClientRect().left : box.right;
    return {
      rowHeight: box.height,
      offLine: Math.abs((chip.top + chip.bottom) / 2 - (title.top + title.bottom) / 2),
      overName: Math.max(title.right - chip.left, chevron.right - chip.left),
      past: Math.max(chip.right - box.right, chip.right - railLeft),
      clipped: Array.from(el.querySelectorAll("[data-count]")).filter((n) => {
        const r = n.getBoundingClientRect();
        return r.left < chip.left - 0.5 || r.right > chip.right + 0.5 || n.scrollWidth > n.clientWidth + 1;
      }).length,
    };
  });
}

export function expectOnNameLine(place: ChipPlace, touch: boolean) {
  const note = JSON.stringify(place);
  expect(Math.abs(place.rowHeight - (touch ? 44 : 34)), `the row keeps its height: ${note}`).toBeLessThanOrEqual(0.5);
  expect(place.offLine, `the chip is on the name's line: ${note}`).toBeLessThanOrEqual(1.5);
  expect(place.overName, `the chip takes nothing from the name and its arrow: ${note}`).toBeLessThanOrEqual(0.5);
  expect(place.past, `the chip stays in the row, clear of its commands: ${note}`).toBeLessThanOrEqual(0.5);
  expect(place.clipped, `no number is clipped: ${note}`).toBe(0);
}
