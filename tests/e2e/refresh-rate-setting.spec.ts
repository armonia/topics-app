/**
 * The Smoothness row of the Performance level: the shell's own value, written
 * back to the shell, absent where the rate cannot change.
 *
 * @covers REFRESH-01
 */
import { expect, test, type Page } from "@playwright/test";
import { join } from "node:path";
import { hermetic } from "./fixtures/hermetic";
import { fakeTauriShell } from "./helpers/fake-tauri-shell";
import { openPerfPanel } from "./helpers/open-perf-panel";

hermetic(test);
test.use({ serviceWorkers: "block", locale: "it-IT" });

test.beforeEach(async ({ page }) => {
  await page.route("**/api/auth/session", (route) => route.fulfill({
    json: { paired: true, as: "loopback", name: "Attilio", role: "owner", personId: "io" },
  }));
});

/** The shell: null is its answer on a 60 Hz display, or with a WebKit that cannot change the rate. */
const shell = (page: Page, saved: string | null) => fakeTauriShell(page, (value) => {
  let mode = value;
  return (cmd: string, args?: unknown) => {
    if (cmd === "refresh_rate_get") {
      document.documentElement.dataset.refreshRateAsked = "yes";
      return mode;
    }
    if (cmd === "refresh_rate_set") {
      mode = (args as { mode: string }).mode;
      document.documentElement.dataset.refreshRateWritten = mode;
    }
    return null;
  };
}, saved);

async function openPerformance(page: Page) {
  await page.goto("/");
  await openPerfPanel(page);
  await expect(page.getByTestId("perf-cost")).toBeVisible();
}

for (const width of [375, 768, 1440, 3440]) {
  for (const colorScheme of ["light", "dark"] as const) {
    test(`the choice is written to the shell, at ${width} ${colorScheme}`, async ({ page }) => {
      await page.setViewportSize({ width, height: 900 });
      await page.emulateMedia({ colorScheme });
      await shell(page, "auto");
      await openPerformance(page);
      const row = page.getByTestId("perf-refresh-rate");
      await row.scrollIntoViewIfNeeded();
      await expect(row.getByRole("radio", { name: /Automatica|Automatic/ })).toBeChecked();
      expect(await row.evaluate((el) => el.scrollWidth - el.clientWidth), "the row spills").toBeLessThanOrEqual(0);
      if (process.env.SHOTS_DIR) await page.screenshot({ path: join(process.env.SHOTS_DIR, `fluidita-${colorScheme}-${width}.png`) });
      await row.getByRole("radio", { name: /Massima|Maximum/ }).click();
      await expect(row.getByRole("radio", { name: /Massima|Maximum/ })).toBeChecked();
      await expect(page.locator("html")).toHaveAttribute("data-refresh-rate-written", "max");
    });
  }
}

test("no row where the shell says it would do nothing, as on a 60 Hz display", async ({ page }) => {
  await shell(page, null);
  await openPerformance(page);
  await expect(page.locator("html")).toHaveAttribute("data-refresh-rate-asked", "yes");
  await expect(page.getByTestId("perf-refresh-rate")).toHaveCount(0);
});

test("no row in a plain browser", async ({ page }) => {
  await openPerformance(page);
  await expect(page.getByTestId("perf-refresh-rate")).toHaveCount(0);
});
