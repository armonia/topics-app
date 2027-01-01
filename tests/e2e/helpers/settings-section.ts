/** What the two section specs share: opening an address of the page, and measuring a section at every width. */
import { resolve } from "node:path";
import { expect, type Page } from "@playwright/test";

export const json = (body: unknown, status = 200) => ({ status, contentType: "application/json", body: JSON.stringify(body) });

/**
 * Opens the page at an address. The app listens for the event only after its
 * first read of the panes: one sent right after the load can land on nobody
 * (seen on WebKit), so it is sent again until the page shows.
 */
export async function sendToSettings(page: Page, place: string) {
  await expect(async () => {
    await page.evaluate((hash) => {
      window.location.hash = hash;
      window.dispatchEvent(new CustomEvent("topics:open-utility", { detail: { type: "settings" } }));
    }, `#impostazioni/${place}`);
    await expect(page.getByTestId("settings-pane")).toBeVisible({ timeout: 2_000 });
  }).toPass({ timeout: 20_000 });
}

export async function openPlace(page: Page, place: string) {
  await sendToSettings(page, place);
  await expect(page.getByTestId("settings-pane")).toHaveAttribute("data-place", place.split("/")[0]!);
}

interface AxeWindow { axe: { run: (root: string) => Promise<{ violations: Array<{ id: string; nodes: Array<{ target: unknown; failureSummary?: string }> }> }> } }

export async function axeViolations(page: Page): Promise<string[]> {
  if (!(await page.evaluate(() => "axe" in window))) await page.addScriptTag({ path: resolve(__dirname, "../../../node_modules/axe-core/axe.min.js") });
  return page.evaluate(async () => {
    const { violations } = await (window as unknown as AxeWindow).axe.run('[data-testid="settings-pane"]');
    return violations.flatMap((v) => v.nodes.slice(0, 3).map((n) => `${v.id}: ${String(n.target)} ${n.failureSummary ?? ""}`.slice(0, 260)));
  });
}

/** Nothing sideways and nothing for axe, light and dark, with a picture of each (the CI uploads them). */
export async function measureSection(page: Page, section: string, width: number, ready: () => Promise<void>) {
  await openPlace(page, "appearance");
  await page.getByTestId("settings-theme-system").click();
  for (const scheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme: scheme, reducedMotion: "reduce" });
    await expect(page.locator("html")).toHaveClass(scheme === "dark" ? /dark/ : /^(?!.*dark)/);
    await openPlace(page, section);
    await ready();
    const sideways = await page.getByTestId("settings-body").evaluate((body) => body.scrollWidth - body.clientWidth);
    expect.soft(sideways, `${section} ${scheme} ${width}`).toBeLessThanOrEqual(1);
    expect.soft(await axeViolations(page), `${section} ${scheme} ${width}`).toEqual([]);
    await page.getByTestId("settings-body").evaluate((body) => body.scrollTo(0, 0));
    await page.screenshot({ path: `test-results/visual-proof/settings-${section}-${scheme}-${width}.png` });
  }
}

export const WIDTHS = [[390, 844], [834, 1112], [1440, 1100], [3440, 1440]] as const;
