import type { Page } from "@playwright/test";

/**
 * Brings a real drag to rest at (x, y): the pointer goes there, then one more
 * step over the same element and back.
 *
 * Measured with a capture listener on window (12 pointer steps, main and this
 * branch alike, 12/12): under Playwright each pointer step that crosses into a
 * new element delivers dragenter/dragleave and no dragover, and a drag at rest
 * fires none of the periodic dragovers a person's drag does. The overlay is
 * decided on dragover, so the step that arrives on the target can leave the
 * previous one (or none) on screen. A second step inside the target is the
 * dragover a hand resting there owes the page: one deterministic move, no
 * synthetic event, no retry.
 */
export async function restDragAt(page: Page, x: number, y: number): Promise<void> {
  await page.mouse.move(x, y);
  await page.mouse.move(x + 2, y + 2);
  await page.mouse.move(x, y);
}
