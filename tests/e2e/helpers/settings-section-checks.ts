/** Opening a setting of the Settings page by its address, and what every section must hold at any width. */
import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { expect, type Page } from "@playwright/test";

export async function openSettingsAt(page: Page, place: string) {
  await page.evaluate((hash) => {
    window.location.hash = hash;
    window.dispatchEvent(new CustomEvent("topics:open-utility", { detail: { type: "settings" } }));
  }, `#impostazioni/${place}`);
  await expect(page.getByTestId("settings-pane")).toBeVisible();
}

interface AxeWindow { axe: { run: (root: string) => Promise<{ violations: Array<{ id: string; nodes: Array<{ target: unknown; failureSummary?: string }> }> }> } }

/** What axe finds wrong inside the page, as readable lines. */
export async function axeViolations(page: Page): Promise<string[]> {
  if (!(await page.evaluate(() => "axe" in window))) await page.addScriptTag({ path: resolve(__dirname, "../../../node_modules/axe-core/axe.min.js") });
  return page.evaluate(async () => {
    const { violations } = await (window as unknown as AxeWindow).axe.run('[data-testid="settings-pane"]');
    return violations.flatMap((v) => v.nodes.slice(0, 3).map((n) => `${v.id}: ${String(n.target)} ${n.failureSummary ?? ""}`.slice(0, 260)));
  });
}

/** What sticks out of its section, or makes the window scroll sideways. */
export async function sidewaysOverflow(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const out: string[] = [];
    if (document.documentElement.scrollWidth > window.innerWidth) out.push(`window ${document.documentElement.scrollWidth} > ${window.innerWidth}`);
    for (const box of document.querySelectorAll('[data-testid="settings-pane"] [data-setting]')) {
      const edge = box.getBoundingClientRect();
      for (const el of box.querySelectorAll("*")) {
        const b = el.getBoundingClientRect();
        // A clipped text keeps its full box only inside the element that clips it.
        if (b.width === 0 || el.closest(".truncate")) continue;
        if (b.right > edge.right + 1 || b.left < edge.left - 1) out.push(`${box.getAttribute("data-setting")}: ${el.tagName} ${(el.textContent ?? "").slice(0, 40)}`);
      }
    }
    return out.slice(0, 6);
  });
}

/** The commands of the sections a finger cannot hit: under 44px tall. */
export async function shortTargets(page: Page): Promise<string[]> {
  return page.evaluate(() => [...document.querySelectorAll('[data-testid="settings-pane"] [data-setting] :is(button, input)')]
    .map((el) => ({ el, h: el.getBoundingClientRect().height }))
    .filter(({ h }) => h > 0 && h < 43.5)
    .map(({ el, h }) => `${el.getAttribute("data-testid") ?? el.getAttribute("aria-label") ?? el.textContent}: ${Math.round(h)}`)
    .slice(0, 8));
}

/**
 * The evidence picture of a section, when `SETTINGS_SHOTS` names a folder. The
 * window grows to the height of the section, which scrolls inside its pane.
 */
export async function shootSection(page: Page, name: string, width: number, height: number) {
  const dir = process.env.SETTINGS_SHOTS;
  if (!dir) return;
  mkdirSync(dir, { recursive: true });
  await page.setViewportSize({ width, height });
  for (const scheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme: scheme, reducedMotion: "reduce" });
    await expect(page.locator("html")).toHaveClass(scheme === "dark" ? /dark/ : /^(?!.*\bdark\b)/);
    await page.screenshot({ path: join(dir, `${name}-${width}-${scheme === "dark" ? "scuro" : "chiaro"}.png`), animations: "disabled" });
  }
  await page.emulateMedia({ colorScheme: "light" });
}
