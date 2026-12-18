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
    await page.screenshot({ path: `test-results/visual-proof/person-key-alarm-${width}.png` });
    await page.getByTestId("person-key-alarm-action").click();
    await expect(alarm).toHaveCount(0);
  });
}
