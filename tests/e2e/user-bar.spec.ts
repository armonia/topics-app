/**
 * THE USER BAR SAYS WHAT EACH FIGURE IS, AND «SISTEMA» LIVES IN ITS MENU.
 *
 * Reported on 18/12: the card at the foot of the column showed «1.9 GB 12%»
 * and a yellow dot without saying what any of them was, the frame rate was
 * nowhere, and «Sistema» was a row of its own beside a second «Sistema» in the
 * menu. What is checked here, on the real app:
 *
 *   · memory, CPU and frame rate are chips with an icon and an accessible
 *     name that says, in a sentence, that they are Topics' own;
 *   · the frame rate carries its recent history as a sparkline;
 *   · the Mac's load is a separate mark, named as the Mac's;
 *   · the «Sistema» row is gone from the column, the menu has a «Sistema»
 *     entry that opens the System page, and the level that used to share its
 *     name is now «Prestazioni e agenti»;
 *   · with problems > 0 a badge on the card says how many, without opening
 *     anything (22/11: nothing hidden).
 *
 * With `USER_BAR_SHOTS_DIR` set it also writes the delivery shots (foot of the
 * column and open menu, 375 and 1440, light and dark) into that folder: the
 * same test, run on the old bundle and the new one, gives the before/after.
 *
 * @covers STATUSLINE-04
 */
import { test, expect, type Page } from "@playwright/test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { hermetic } from "./fixtures/hermetic";
import { openPhoneHomeTools } from "./helpers/phone-home-tools";
import { populated, stubIdentity, withMachineNumbers } from "./helpers/identity-stub";

hermetic(test);

const json = (body: unknown) => ({ status: 200, contentType: "application/json", body: JSON.stringify(body) });

const PROBLEMS = [
  { id: "job-without-agent:j1", type: "job-without-agent", severity: "error", sentence: "The scheduled job has no agent.", destination: { section: "jobs", ref: "j1" } },
  { id: "memory-unreceived:agent:gtm", type: "memory-unreceived", severity: "warning", sentence: "Nobody receives it.", destination: { section: "memory", agentId: "gtm" } },
];

async function stage(page: Page, problems: unknown[]) {
  await withMachineNumbers(page);
  await stubIdentity(page, populated());
  await page.route("**/api/system/agents-health*", (r) => r.fulfill(json({ problems, count: problems.length, types: [] })));
  await page.goto("/");
  const card = page.getByTestId("identity-me-profile");
  await expect(card).toBeVisible({ timeout: 20_000 });
  return card;
}

test.describe("the user bar", () => {
  test.use({ viewport: { width: 1440, height: 900 } });

  test("USERBAR-01: memory, CPU and frame rate are named chips, the frame rate has its history", async ({ page }) => {
    const card = await stage(page, []);
    const memory = card.getByTestId("figure-memory");
    const cpu = card.getByTestId("figure-cpu");
    const fps = card.getByTestId("figure-fps");
    await expect(memory).toHaveAttribute("aria-label", /^Memoria usata da Topics, app e server: ~?\d+(\.\d+)? (MB|GB)/, { timeout: 20_000 });
    await expect(cpu).toHaveAttribute("aria-label", /^Processore usato da Topics, app e server: \d+% di tutto il Mac/, { timeout: 20_000 });
    await expect(fps).toHaveAttribute("aria-label", /^Fluidità di Topics: \d+ fotogrammi al secondo/, { timeout: 20_000 });
    // The tooltip is the same sentence: one place words it.
    await expect(memory).toHaveAttribute("title", (await memory.getAttribute("aria-label"))!);
    // Each chip has its glyph: an icon for memory and CPU, the curve for frames.
    await expect(memory.locator("svg")).toHaveCount(1);
    await expect(cpu.locator("svg")).toHaveCount(1);
    await expect(fps.getByTestId("figure-fps-sparkline")).toBeVisible();
    await expect(fps.locator("polyline")).toHaveAttribute("points", /\d/);
    // The history grows: a second resting sample adds a minimum over a span.
    await expect(fps).toHaveAttribute("aria-label", /minimo \d+ negli ultimi \d+ (s|min)/, { timeout: 15_000 });
  });

  test("USERBAR-02: the Mac's load is its own mark, named as the Mac's", async ({ page }) => {
    const card = await stage(page, []);
    const mark = card.getByTestId("connection-status");
    await expect(mark).toHaveAttribute("role", "img");
    await expect(mark).toHaveAttribute("aria-label", /Carico del Mac/, { timeout: 20_000 });
    await expect(mark.locator("svg")).toHaveCount(1);
  });

  test("USERBAR-03: no «Sistema» row in the column; the menu has it, it opens the page, and the badge counts the problems", async ({ page }) => {
    const card = await stage(page, PROBLEMS);
    await expect(page.getByTestId("sidebar-system")).toHaveCount(0);

    const badge = card.getByTestId("identity-system-problems");
    await expect(badge).toHaveText("2", { timeout: 20_000 });
    await expect(badge).toHaveAttribute("data-severity", "error");
    await expect(badge).toHaveAttribute("aria-label", "2 problemi da sistemare: apri Sistema dal menu");

    await card.click();
    const menu = page.getByTestId("profile-menu");
    await expect(menu).toBeVisible({ timeout: 10_000 });
    const entry = menu.getByTestId("menu-system-page");
    await expect(entry).toContainText("Sistema");
    await expect(entry.getByTestId("menu-system-page-count")).toHaveText("2 da sistemare");
    // ONE «Sistema»: the level beside it says what it holds.
    await expect(menu.getByTestId("menu-system-status")).toContainText("Prestazioni e agenti");
    await expect(menu.getByText("Sistema", { exact: true })).toHaveCount(1);

    await entry.click();
    await expect(page.getByTestId("system-pane")).toBeVisible({ timeout: 15_000 });
    await expect(menu).toHaveCount(0);
  });

  test("USERBAR-04: no problems, no badge", async ({ page }) => {
    const card = await stage(page, []);
    await expect(card.getByTestId("figure-memory")).toBeVisible({ timeout: 20_000 });
    await expect(card.getByTestId("identity-system-problems")).toHaveCount(0);
  });

  test("USERBAR-05: a right click on the card opens its menu, not the browser's", async ({ page }) => {
    const card = await stage(page, []);
    await card.click({ button: "right" });
    await expect(page.getByTestId("profile-menu")).toBeVisible({ timeout: 10_000 });
  });
});

/* ── Delivery shots, only when asked for ─────────────────────────────────── */

const SHOTS_DIR = process.env.USER_BAR_SHOTS_DIR;

for (const scheme of ["light", "dark"] as const) {
  test.describe(`shots ${scheme}`, () => {
    test.skip(!SHOTS_DIR, "USER_BAR_SHOTS_DIR not set");
    test.use({ colorScheme: scheme });

    test(`USERBAR-SHOT 1440 ${scheme}`, async ({ page }) => {
      await page.setViewportSize({ width: 1440, height: 900 });
      const card = await stage(page, PROBLEMS);
      mkdirSync(SHOTS_DIR!, { recursive: true });
      // Settled: the figures and at least one frame-rate sample landed (the
      // old bundle has neither chip, so it waits on the numbers alone).
      await expect(card.getByTestId("metrics-total")).toContainText("%", { timeout: 20_000 });
      await page.waitForTimeout(5_000);
      await page.mouse.move(900, 500);
      const column = page.locator('[aria-label="Topics sidebar"]');
      const box = (await column.boundingBox())!;
      const footTop = Math.max(0, box.y + box.height - 160);
      await page.screenshot({ path: join(SHOTS_DIR!, `foot-1440-${scheme}.png`), clip: { x: box.x, y: footTop, width: box.width, height: box.y + box.height - footTop } });
      await card.click();
      const menu = page.getByTestId("profile-menu");
      await expect(menu).toBeVisible({ timeout: 10_000 });
      await page.waitForTimeout(600);
      const m = (await menu.boundingBox())!;
      const top = Math.min(m.y, footTop) - 8;
      await page.screenshot({ path: join(SHOTS_DIR!, `menu-1440-${scheme}.png`), clip: { x: 0, y: Math.max(0, top), width: Math.max(m.x + m.width, box.width) + 16, height: 900 - Math.max(0, top) } });
    });

    test(`USERBAR-SHOT 375 ${scheme}`, async ({ page }) => {
      await page.setViewportSize({ width: 375, height: 812 });
      await withMachineNumbers(page);
      await stubIdentity(page, populated());
      await page.route("**/api/system/agents-health*", (r) => r.fulfill(json({ problems: PROBLEMS, count: 2, types: [] })));
      await page.goto("/");
      mkdirSync(SHOTS_DIR!, { recursive: true });
      await page.getByTestId("mobile-chrome-bar").waitFor({ timeout: 20_000 });
      await page.waitForTimeout(3_000);
      await page.screenshot({ path: join(SHOTS_DIR!, `foot-375-${scheme}.png`) });
      const tools = await openPhoneHomeTools(page);
      await tools.getByTestId("sidebar-topics-menu").click();
      await expect(page.getByTestId("sidebar-system-menu")).toBeVisible({ timeout: 10_000 });
      await page.waitForTimeout(600);
      await page.screenshot({ path: join(SHOTS_DIR!, `menu-375-${scheme}.png`) });
    });
  });
}
