import { expect, type Locator } from "@playwright/test";

/**
 * A menu keeps ONE width: through its levels, while data arrives, whatever the
 * length of the names in it.
 *
 * Generic on purpose: it knows nothing of the app. `visit` opens each level in
 * turn and returns the panel to measure; the first one sets the width. Measured
 * on the border box, and on the content too: a panel with the right box whose
 * rows spill out of it is still a menu of the wrong width.
 */
export interface MenuLevel {
  name: string;
  open: () => Promise<Locator>;
}

export async function menuPanelWidth(panel: Locator): Promise<number> {
  return panel.evaluate((el) => Math.round(el.getBoundingClientRect().width * 10) / 10);
}

export async function expectConstantWidth(levels: readonly MenuLevel[]): Promise<number> {
  let width: number | undefined;
  for (const level of levels) {
    const panel = await level.open();
    await expect(panel, `${level.name} is open`).toBeVisible();
    const now = await menuPanelWidth(panel);
    width ??= now;
    expect(now, `${level.name} has the width of the first level`).toBe(width);
    const spill = await panel.evaluate((el) => el.scrollWidth - el.clientWidth);
    expect(spill, `${level.name}: rows spill out of the panel`).toBeLessThanOrEqual(0);
  }
  return width ?? 0;
}
