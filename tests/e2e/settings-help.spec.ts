/**
 * «Help and version» on the Settings page: every entry opened by its address,
 * its main gesture made and its effect read back.
 *
 * @covers SETPAGE-10
 */
import { expect, test, type BrowserContext, type Page } from "@playwright/test";
import { hermetic } from "./fixtures/hermetic";
import { goToApp } from "./helpers";
import { axeViolations, openSettingsAt, shootSection, shortTargets, sidewaysOverflow } from "./helpers/settings-section-checks";
import { VIDEO_ON } from "./video-evidence";

hermetic(test);
test.use({ video: VIDEO_ON });

const ENTRIES = ["version", "shortcuts", "transfer", "firstRun", "support", "restart"] as const;

const line = (it: string) => ({ it, en: "", scope: null, breaking: false });
const release = (version: string, fresh: string[]) => ({
  version, date: "2026-12-30", sections: { new: fresh.map(line), fixes: [], perf: [], internal: [] },
});

async function fake(page: Page, context: BrowserContext, lines: string[] | null = ["Prima novità di prova", "Seconda novità di prova", "Terza novità di prova", "Quarta novità di prova"]) {
  const world = { down: false };
  await page.route("**/api/version", (r) => r.fulfill({ json: { version: "9.9.9" }, headers: { "Cache-Control": "no-store" } }));
  await context.route("**/changelog.json", (r) => (world.down ? r.fulfill({ status: 500 }) : r.fulfill({ json: [release("9.9.9", lines ?? [])] })));
  return world;
}

const entry = (page: Page, id: string) => page.locator(`[data-testid="settings-pane"] [data-setting="${id}"]`);

test.afterEach(async ({ page }) => { await page.unrouteAll({ behavior: "ignoreErrors" }); });

test("SETPAGE-10: every entry has its address", async ({ page, context }) => {
  await fake(page, context);
  await goToApp(page);
  for (const id of ENTRIES) {
    await openSettingsAt(page, `help/${id}`);
    await expect(entry(page, id)).toBeInViewport();
    await expect(entry(page, id)).toHaveAttribute("data-lit", "true");
  }
});

test("SETPAGE-10b: the version, a stale bundle, and the changes of the running version", async ({ page, context }) => {
  await fake(page, context);
  await goToApp(page);
  await openSettingsAt(page, "help/version");
  await expect(page.getByTestId("settings-version")).toHaveText("Topics 9.9.9");
  await expect(page.getByTestId("settings-update-state")).toHaveText("Sei sulla versione web più recente.");
  await expect(page.getByTestId("settings-version-drift")).toContainText("9.9.9");
  await expect(page.getByTestId("settings-version-platform")).toContainText("Web");
  await expect(page.getByTestId("settings-changelog-line")).toHaveCount(3);
  await page.getByTestId("settings-changelog-all").click();
  await expect(page.getByTestId("changelog-modal")).toContainText("Quarta novità di prova");
});

test("SETPAGE-10c: the shortcuts, the first-run setup and the community", async ({ page, context }) => {
  await fake(page, context);
  await context.route("https://discord.gg/**", (r) => r.fulfill({ body: "ok" }));
  await goToApp(page);
  await openSettingsAt(page, "help/shortcuts");
  await expect(page.getByTestId("settings-shortcuts")).toContainText("Tavolozza dei comandi");
  await page.getByTestId("settings-shortcuts-all").click();
  await expect(page.getByTestId("keyboard-shortcuts")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("keyboard-shortcuts")).toHaveCount(0);

  const opened = context.waitForEvent("page");
  await page.getByTestId("settings-support").click();
  const community = await opened;
  expect(community.url()).toContain("discord.gg");
  await community.close();

  // A browser can only reload: the restart of the desktop app is not offered.
  await expect(page.getByTestId("settings-restart")).toHaveCount(0);
  await page.evaluate(() => { (window as unknown as { beforeReload?: boolean }).beforeReload = true; });
  await page.getByTestId("settings-reload").click();
  await page.waitForFunction(() => !(window as unknown as { beforeReload?: boolean }).beforeReload);
  await openSettingsAt(page, "help/firstRun");
  await page.getByTestId("settings-first-run").click();
  await expect(page.getByTestId("first-run")).toBeVisible();
});

test("SETPAGE-10d: no changes noted is said, and a changelog that fails can be read again", async ({ page, context }) => {
  const world = await fake(page, context, []);
  await goToApp(page);
  await openSettingsAt(page, "help/version");
  await expect(page.getByTestId("settings-changelog-empty")).toBeVisible();
  world.down = true;
  await page.reload();
  await expect(page.getByTestId("settings-changelog-failed")).toBeVisible({ timeout: 20_000 });
  world.down = false;
  await page.getByTestId("settings-changelog-again").click();
  await expect(page.getByTestId("settings-changelog-empty")).toBeVisible();
});

const LONG = `Novità di prova ${"con una parola lunghissima-senza-pause-".repeat(6)}`;

for (const width of [390, 834, 1440, 3440]) {
  test.describe(`at ${width}`, () => {
    test.use({ viewport: { width, height: 900 }, hasTouch: width < 1000, isMobile: width < 500 });
    test(`SETPAGE-10e: nothing sticks out, fingers have 44px and axe finds nothing`, async ({ page, context }) => {
      await fake(page, context, [LONG, "Seconda novità di prova"]);
      await goToApp(page);
      await openSettingsAt(page, "help/version");
      await expect(page.getByTestId("settings-changelog-line")).toHaveCount(2);
      for (const id of ENTRIES) await expect(entry(page, id)).toBeVisible();
      expect(await sidewaysOverflow(page)).toEqual([]);
      if (width < 1000) expect(await shortTargets(page)).toEqual([]);
      expect(await axeViolations(page)).toEqual([]);
    });
  });
}

// The pictures are taken only when SETTINGS_SHOTS names a folder.
for (const [width, height] of (process.env.SETTINGS_SHOTS ? [[1440, 1400], [834, 1500], [390, 1900]] as const : [])) {
  test(`SETPAGE-10f: the evidence pictures at ${width}`, async ({ page, context }) => {
    await page.setViewportSize({ width, height });
    await fake(page, context, ["I progetti in colonna tengono la loro forma quando si aprono", "I tuoi messaggi si raggiungono dal bordo destro della chat", "Il consumo è in percentuale della quota"]);
    // The drift line is a fact of a development machine, not of the picture.
    await page.unroute("**/api/version");
    await context.unroute("**/changelog.json");
    await context.route("**/changelog.json", (r) => r.fulfill({ json: [release("0.0.1", ["I progetti in colonna tengono la loro forma quando si aprono", "I tuoi messaggi si raggiungono dal bordo destro della chat", "Il consumo è in percentuale della quota"])] }));
    await goToApp(page);
    await openSettingsAt(page, "help/version");
    await expect(page.getByTestId("settings-changelog-line")).toHaveCount(3);
    await expect(entry(page, "version")).not.toHaveAttribute("data-lit", "true");
    await shootSection(page, "aiuto-e-versione", width, height);
  });
}
