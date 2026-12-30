/**
 * The address edited on its tab (TABSHEET-01), measured: where a text is drawn,
 * where the field has settled, where the neighbours are. Used by
 * `tab-address-field.spec.ts`.
 */
import { test, expect, type APIRequestContext, type Locator, type Page } from "@playwright/test";
import { seedPaneStore } from "./api-fixtures";
import { E2E_BASE } from "./test-server";

export const tabsAt = (tabsPosition: "side" | "top") => ({
  cookies: [],
  origins: [{ origin: E2E_BASE, localStorage: [{ name: "app-settings", value: JSON.stringify({ tabsPosition }) }] }],
});

export interface SeededPane { id: string; type: string; [key: string]: unknown }

export const browserPane = (id: string, title: string, url: string): SeededPane =>
  ({ id: `browser:e2e-field-${id}`, type: "browser", title, titleSource: "user", url });

/** `panes` in one group, `active` in front. */
export const seedRow = (request: APIRequestContext, panes: SeededPane[], active = panes[0]!.id) => seedPaneStore(request, () => ({
  panes: Object.fromEntries(panes.map((p) => [p.id, { openedAt: Date.now(), ...p }])),
  groups: {
    "group:default": { id: "group:default", paneIds: panes.map((p) => p.id), splitRatio: 1, splitAxis: "horizontal", activePaneId: active },
  },
  projects: {}, groupOrder: ["group:default"], closedStack: [],
}));

export const addressInput = (page: Page): Locator => page.getByTestId("browser-tab-address-input");

export interface Box { x: number; y: number; width: number; height: number }
export const boxOf = async (l: Locator): Promise<Box> => (await l.boundingBox())!;

export interface Written { x: number; middle: number; size: number }

/** Where a text is written and how big it is DRAWN: a field scaled down for a
 *  touch screen is measured as it looks, not as it is declared. */
export const written = (el: Locator): Promise<Written> => el.evaluate((node) => {
  const e = node as HTMLElement;
  const r = e.getBoundingClientRect();
  // From the transform, not from height over `offsetHeight`: that one is rounded to a whole pixel.
  const { transform, fontSize } = getComputedStyle(e);
  const scale = transform === "none" ? 1 : new DOMMatrix(transform).a;
  return { x: r.left, middle: r.top + r.height / 2, size: Number.parseFloat(fontSize) * scale };
});

/** The field's text stands where `before` stood, at the same size. */
export async function expectSameText(before: Written, field: Locator, why: string): Promise<void> {
  const after = await written(field);
  expect(Math.abs(after.x - before.x), `${why}: same x`).toBeLessThanOrEqual(0.5);
  expect(Math.abs(after.middle - before.middle), `${why}: same y`).toBeLessThanOrEqual(0.5);
  expect(Math.abs(after.size - before.size), `${why}: same size`).toBeLessThanOrEqual(0.1);
}

/** The box of a surface once it has stopped widening and moving. */
export async function settledField(field: Locator): Promise<Box> {
  await expect(field).toBeVisible();
  let last: Box = { x: -1, y: -1, width: -1, height: -1 };
  await expect.poll(async () => {
    const now = await boxOf(field);
    const still = Math.abs(now.width - last.width) + Math.abs(now.x - last.x) + Math.abs(now.y - last.y) < 0.1;
    last = now;
    return still;
  }, { intervals: [120] }).toBe(true);
  return boxOf(field);
}

/** The right edge of the column, 0 when it is not on screen. */
export const columnEdge = (page: Page): Promise<number> => page.evaluate(() => {
  const r = document.querySelector("[data-sidebar]")?.getBoundingClientRect();
  return r ? Math.max(0, r.right) : 0;
});

/** Every tab of the row: who, from where, how wide. */
export const rowBoxes = (page: Page) => page.locator('[data-testid="panel-tab-bar"] [role="tab"]').evaluateAll((tabs) => tabs.map((t) => {
  const r = t.getBoundingClientRect();
  return [t.getAttribute("data-pane-id"), Math.round(r.left * 10) / 10, Math.round(r.width * 10) / 10];
}));

/** The scene, light and dark, among the run's artifacts. */
export async function photos(page: Page, name: string): Promise<void> {
  for (const colorScheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme });
    await expect.poll(() => page.evaluate(() => document.documentElement.classList.contains("dark"))).toBe(colorScheme === "dark");
    await page.screenshot({ path: test.info().outputPath(`tab-address-${name}-${colorScheme}.png`) });
  }
  await page.emulateMedia({ colorScheme: "light" });
}
