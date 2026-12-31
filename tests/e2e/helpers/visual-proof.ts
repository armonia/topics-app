/**
 * The four widths of the design-system gate, for the specs whose screens go in
 * a visual-proof.json.
 */
import { expect, type Locator, type Page } from "@playwright/test";
import { mkdirSync } from "node:fs";

const SHOTS = "test-results/visual-proof";
export const DESKTOP = { width: 1440, height: 900 };
const SIZES = [DESKTOP, { width: 3440, height: 1440 }, { width: 768, height: 1024 }, { width: 375, height: 812 }];

export const shown = (target: Locator, timeout: number) => target.waitFor({ state: "visible", timeout }).then(() => true, () => false);

/** Visible now, and not dropped while the layout of a new width settles. */
export async function stays(field: Locator): Promise<boolean> {
  return (await shown(field, 1_000)) && !(await field.waitFor({ state: "hidden", timeout: 700 }).then(() => true, () => false));
}

/**
 * The field at the four widths. A width can move the pane to another layout and
 * mount it again, closing the form: `reopen` opens it as a person would, and the
 * draft has to be there again.
 */
export async function shoot(page: Page, name: string, field: Locator, reopen: () => Promise<void>): Promise<void> {
  mkdirSync(SHOTS, { recursive: true });
  for (const size of SIZES) {
    await page.setViewportSize(size);
    await expect(async () => {
      if (!(await stays(field))) await reopen();
      // Only when it is out of sight, a dialog that scrolls inside included: scrolling to a wide editor would also move it sideways.
      await field.evaluate((el) => {
        const { left, top, width, height } = el.getBoundingClientRect();
        const hit = document.elementFromPoint(left + width / 2, top + height / 2);
        if (!hit || !el.contains(hit)) el.scrollIntoView({ block: "center" });
      }, undefined, { timeout: 2_000 });
      await expect(field, `${name} at ${size.width}px`).toBeVisible({ timeout: 2_000 });
    }).toPass({ timeout: 40_000 });
    await page.screenshot({ path: `${SHOTS}/${name}-${size.width}.png`, animations: "disabled" });
  }
}
