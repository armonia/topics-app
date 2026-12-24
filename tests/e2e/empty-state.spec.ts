/**
 * The shared `EmptyState` is readable in both themes. Its surface here is the
 * whole history searched for a word nothing holds: ⌘K alone always has a row
 * (asking in a chat), so it is never empty.
 *
 * As in board-theme.spec.ts the theme goes through `emulateMedia` and a 1×1
 * canvas measures the contrast.
 */
import { expect, type Page } from "@playwright/test";
import { test } from "./fixtures/command-palette.fixture";
import { goToApp } from "./helpers";
import { hermetic } from "./fixtures/hermetic";
import { mkdirSync, writeFileSync } from "fs";
import { homedir } from "os";
import { join } from "path";

hermetic(test);

const MEDIA_DIR = join(homedir(), ".topics", "media");

/** Contrasto WCAG reale del testo di un elemento sullo sfondo composito. */
async function contrastOf(page: Page, selector: string): Promise<{ ratio: number; color: string; bg: string }> {
  return page.evaluate((sel) => {
    const el = document.querySelector(sel);
    if (!el) throw new Error(`nessun elemento per il selettore ${sel}`);
    const probe = document.createElement("canvas");
    probe.width = probe.height = 1;
    const ctx = probe.getContext("2d", { willReadFrequently: true })!;
    const parse = (s: string): [number, number, number, number] => {
      ctx.clearRect(0, 0, 1, 1);
      ctx.fillStyle = "#000";
      ctx.fillStyle = s;
      ctx.fillRect(0, 0, 1, 1);
      const [r, g, b, a] = ctx.getImageData(0, 0, 1, 1).data;
      return [r, g, b, a / 255];
    };
    const effectiveBg = (start: Element): [number, number, number] => {
      const stack: [number, number, number, number][] = [];
      let node: Element | null = start;
      while (node) {
        const [r, g, b, a] = parse(getComputedStyle(node).backgroundColor);
        if (a > 0) {
          stack.push([r, g, b, a]);
          if (a >= 1) break;
        }
        node = node.parentElement;
      }
      let [br, bg_, bb] = [255, 255, 255];
      for (let i = stack.length - 1; i >= 0; i--) {
        const [r, g, b, a] = stack[i];
        br = r * a + br * (1 - a);
        bg_ = g * a + bg_ * (1 - a);
        bb = b * a + bb * (1 - a);
      }
      return [br, bg_, bb];
    };
    const lum = ([r, g, b]: number[]) => {
      const f = (c: number) => {
        const cs = c / 255;
        return cs <= 0.03928 ? cs / 12.92 : Math.pow((cs + 0.055) / 1.055, 2.4);
      };
      return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
    };
    const fg = parse(getComputedStyle(el).color);
    const bg = effectiveBg(el);
    const l1 = lum([fg[0], fg[1], fg[2]]);
    const l2 = lum(bg);
    const ratio = (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
    const toStr = (c: number[]) => `rgb(${Math.round(c[0])}, ${Math.round(c[1])}, ${Math.round(c[2])})`;
    return { ratio, color: toStr(fg), bg: toStr(bg) };
  }, selector);
}

test.describe("EmptyState", () => {
  test.beforeAll(() => {
    mkdirSync(MEDIA_DIR, { recursive: true });
  });

  for (const scheme of ["dark", "light"] as const) {
    test(`EMPTY-01 (${scheme}): the empty is readable`, async ({ commandPalettePage, page }, testInfo) => {
      test.info().annotations.push({ type: "spec", description: "EMPTY-01" });
      await page.emulateMedia({ colorScheme: scheme });
      await goToApp(page);

      const isDark = await page.evaluate(() => document.documentElement.classList.contains("dark"));
      expect(isDark, `colorScheme=${scheme} → .dark=${scheme === "dark"}`).toBe(scheme === "dark");

      await commandPalettePage.search("cronologia");
      await commandPalettePage.overlay.locator('[data-testid="new-tab-row"][data-kind="history-all"]').click();
      await commandPalettePage.searchInput.fill("zzzqqqxxx-nomatch-9713");
      const empty = commandPalettePage.overlay.getByTestId("empty-state");
      await expect(empty).toBeVisible({ timeout: 5000 });
      // Muted text still has to stand out from the panel (AA for secondary text, 3:1).
      const { ratio, color, bg } = await contrastOf(page, '[data-testid="empty-state"]');
      testInfo.annotations.push({ type: "contrast", description: `${scheme}: ${ratio.toFixed(2)}:1, ${color} on ${bg}` });
      expect(ratio, `contrast in ${scheme} (${color} on ${bg})`).toBeGreaterThanOrEqual(3);

      const png = await commandPalettePage.overlay.screenshot();
      const file = join(MEDIA_DIR, `empty-state-${scheme}.png`);
      writeFileSync(file, png);
      await testInfo.attach(`empty-state-${scheme}.png`, { body: png, contentType: "image/png" });

      await commandPalettePage.close();
    });
  }
});
