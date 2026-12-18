/**
 * THE SIGNING-KEY ALARM IS READ IN FULL AND STAYS UNTIL THE KEY IS RESOLVED (card 5f72fa4e).
 *
 * With the registered key not matching the app's, the shell's verdict is
 * `mismatch`. The alarm is a banner, not a toast: its text wraps (no ellipsis,
 * scrollWidth <= clientWidth), it has no close button, and it goes away only
 * after "Replace the key" is answered with an `ok` verdict. The shell is faked
 * by `helpers/fake-tauri-shell.ts`. @covers PERSONKEY-ALARM-01. Shots at 390 and 1440 for the review.
 */
import { expect, test } from "@playwright/test";
import { hermetic } from "./fixtures/hermetic";
import { fakeTauriShell } from "./helpers/fake-tauri-shell";

hermetic(test);

for (const width of [390, 1440]) {
  test(`mismatch alarm stays and wraps at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await fakeTauriShell(page, () => {
      let state = "mismatch";
      return (cmd: string) => {
        if (cmd === "person_key_status") return { state, remedy: null, managed: true };
        if (cmd === "person_key_replace") {
          state = "ok";
          return { state, remedy: null, managed: true };
        }
        return null;
      };
    });
    await page.goto("/");
    const alarm = page.getByTestId("person-key-alarm");
    await expect(alarm).toBeVisible({ timeout: 15_000 });
    const text = page.getByTestId("person-key-alarm-text");
    const fits = await text.evaluate((el) => el.scrollWidth <= el.clientWidth && !el.className.includes("truncate") && !el.className.includes("line-clamp"));
    expect(fits).toBe(true);
    await expect(alarm.getByRole("button")).toHaveCount(1);
    // The banner takes room: the first element of the sidebar starts below it.
    const bannerBottom = await alarm.evaluate((el) => el.getBoundingClientRect().bottom);
    const probe = page.locator('[aria-label="Topics sidebar"]:visible, [data-testid="mobile-chrome-bar"]:visible').first();
    if (width >= 768) {
      const sidebarTop = await probe.evaluate((el) => el.getBoundingClientRect().top);
      expect(sidebarTop).toBeGreaterThanOrEqual(bannerBottom - 1);
    }
    // AA contrast of the banner text on its ground (>= 4.5:1).
    const ratio = await text.evaluate((el) => {
      const lum = (c: string) => {
        const m = c.match(/[\d.]+/g)!.map(Number);
        const f = (v: number) => { const x = v / 255; return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4; };
        return 0.2126 * f(m[0]) + 0.7152 * f(m[1]) + 0.0722 * f(m[2]);
      };
      const box = el.parentElement!;
      const a = lum(getComputedStyle(el).color), b = lum(getComputedStyle(box).backgroundColor);
      return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
    });
    expect(ratio).toBeGreaterThanOrEqual(4.5);
    await page.screenshot({ path: `test-results/visual-proof/person-key-alarm-${width}.png` });
    await page.getByTestId("person-key-alarm-action").click();
    await expect(alarm).toHaveCount(0);
  });
}
