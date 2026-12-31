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
    json: { paired: true, as: "loopback", name: "Owner", role: "owner", personId: "io" },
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
  await expect(page.getByTestId("settings-figure-memory")).toBeVisible();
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

// The faster rate is a ceiling: it costs only if something keeps drawing. A
// still app must hold no frame loop and no running animation.
test("a still app runs no drawing loop", async ({ page }) => {
  await page.addInitScript(() => {
    const native = window.requestAnimationFrame.bind(window);
    const counter = window as unknown as { framesAsked: number };
    counter.framesAsked = 0;
    window.requestAnimationFrame = (callback) => {
      counter.framesAsked++;
      return native(callback);
    };
  });
  await page.goto("/");
  await expect(page.getByTestId("identity-me-profile")).toBeVisible({ timeout: 20_000 });
  await page.mouse.move(0, 0);
  const framesInTwoSeconds = () =>
    page.evaluate(async () => {
      const counter = window as unknown as { framesAsked: number };
      const before = counter.framesAsked;
      await new Promise((resolve) => setTimeout(resolve, 2_000));
      return counter.framesAsked - before;
    });
  // A loop at 60 Hz would ask for about 120 frames; a stray one-off is not a loop.
  await expect.poll(framesInTwoSeconds, { timeout: 30_000 }).toBeLessThan(10);
  await expect
    .poll(() => page.evaluate(() => document.getAnimations().filter((a) => a.playState === "running").length))
    .toBe(0);
});
