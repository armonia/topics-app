/**
 * THE SIGNING-KEY ALARM IS READ IN FULL AND STAYS UNTIL THE KEY IS RESOLVED (card 5f72fa4e).
 *
 * With the registered key not matching the app's, the shell's verdict is
 * `mismatch`. The alarm is a banner, not a toast: its text wraps (no ellipsis,
 * scrollWidth <= clientWidth), it has no close button, and it goes away only
 * after "Replace the key" is answered with an `ok` verdict. The shell is faked
 * by `helpers/fake-tauri-shell.ts`. @covers PERSONKEY-ALARM-01. Shots at 390 and 1440 for the review.
 */
import { expect, test, type Page } from "@playwright/test";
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
      // Canvas normalises any CSS colour syntax (oklch, color-mix...) to RGBA.
      const ctx = document.createElement("canvas").getContext("2d", { willReadFrequently: true })!;
      const toPixel = (c: string) => {
        ctx.clearRect(0, 0, 1, 1);
        ctx.fillStyle = "#000";
        ctx.fillStyle = c;
        ctx.fillRect(0, 0, 1, 1);
        return Array.from(ctx.getImageData(0, 0, 1, 1).data);
      };
      const f = (v: number) => { const x = v / 255; return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4; };
      const relativeBrightness = (m: number[]) => 0.2126 * f(m[0]) + 0.7152 * f(m[1]) + 0.0722 * f(m[2]);
      let ground = [255, 255, 255, 255];
      for (let n: Element | null = el; n; n = n.parentElement) {
        const c = toPixel(getComputedStyle(n).backgroundColor);
        if (c[3] === 255) { ground = c; break; }
      }
      const a = relativeBrightness(toPixel(getComputedStyle(el).color)), b = relativeBrightness(ground);
      return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
    });
    expect(ratio).toBeGreaterThanOrEqual(4.5);
    // The banner is as tall as its wrapped text (never a clipped sliver), and the app under it is
    // painted before the shot: no black page, fonts and layout settled.
    await expect
      .poll(() => text.evaluate((el) => (el.closest('[data-testid="person-key-alarm"]') as HTMLElement).offsetHeight >= el.scrollHeight && el.scrollHeight >= el.clientHeight))
      .toBe(true);
    const textBox = await text.boundingBox();
    const alarmBox = await alarm.boundingBox();
    expect(alarmBox!.height).toBeGreaterThanOrEqual(textBox!.height);
    if (width < 768) expect(textBox!.height).toBeGreaterThan(24); // wrapped onto several lines
    await expect(page.locator('[aria-label="Topics sidebar"]:visible, [data-testid="mobile-chrome-bar"]:visible').first()).toBeVisible();
    await page.evaluate(() => document.fonts.ready);
    await expect.poll(() => page.evaluate(() => getComputedStyle(document.body).backgroundColor)).not.toBe("rgb(0, 0, 0)");
    await page.screenshot({ path: `test-results/visual-proof/person-key-alarm-${width}.png` });
    await page.getByTestId("person-key-alarm-action").click();
    await expect(alarm).toHaveCount(0);
  });
}

/** The shell of a Mac with no key, and what the TEST server's answer about its own key is. */
async function macWithNoKey(page: Page, enrolled: boolean): Promise<void> {
  await fakeTauriShell(page, () => {
    const seen = ((window as unknown as { __keyCommands: string[] }).__keyCommands = []) as string[];
    return (cmd: string) => {
      seen.push(cmd);
      if (cmd === "person_key_status") return { state: "missing", remedy: null, managed: false };
      return null;
    };
  });
  await page.route("**/api/person-key", (route) =>
    route.request().method() === "GET"
      ? route.fulfill({ json: { enrolled, fingerprint: enrolled ? "0123456789abcdef" : null, codeChannel: false } })
      : route.continue());
}

const appReady = (page: Page) =>
  expect(page.locator('[aria-label="Topics sidebar"]:visible, [data-testid="mobile-chrome-bar"]:visible').first()).toBeVisible({ timeout: 15_000 });

for (const width of [375, 1440]) {
  test(`no key ever registered: nothing at start, an offer when an action needs it, at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await macWithNoKey(page, false);
    const asked = page.waitForResponse((r) => r.url().endsWith("/api/person-key"), { timeout: 10_000 }).catch(() => null);
    await page.goto("/");
    await appReady(page);
    await asked;
    await page.evaluate(() => new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
    await page.screenshot({ path: `test-results/visual-proof/person-key-none-${width}.png` });
    const alarm = page.getByTestId("person-key-alarm");
    await expect(alarm).toHaveCount(0);
    // The public key is what CREATES a key on macOS: not at start.
    expect(await page.evaluate(() => (window as unknown as { __keyCommands: string[] }).__keyCommands)).not.toContain("person_public_key");

    await page.route("**/api/app-settings", (route) =>
      route.request().method() === "PUT" ? route.fulfill({ status: 403, json: { error: "only the person", code: "person_only" } }) : route.continue());
    await page.evaluate(() => fetch("/api/app-settings", { method: "PUT", body: "{}" }).then((r) => r.status));
    await expect(page.getByTestId("person-key-register-first")).toBeVisible();
    await page.screenshot({ path: `test-results/visual-proof/person-key-offer-${width}.png` });
    await page.getByTestId("person-key-not-now").click();
    await expect(alarm).toHaveCount(0);
  });
}

test("the server holds a key this app does not have: the alarm stays", async ({ page }) => {
  await macWithNoKey(page, true);
  await page.goto("/");
  await expect(page.getByTestId("person-key-alarm-action")).toBeVisible({ timeout: 15_000 });
});
