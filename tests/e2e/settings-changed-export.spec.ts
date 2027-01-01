/**
 * «CHANGED», «EXPORT» AND «IMPORT» of the Settings page: the choices are made
 * with the real controls or the real server, the file is the one the page wrote,
 * and what a press changed is read back from where it lives.
 *
 * @covers SETPAGE-14, SETPAGE-15
 */
import { readFile } from "node:fs/promises";
import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { hermetic } from "./fixtures/hermetic";
import { goToApp } from "./helpers";
import { measureSection, openPlace, WIDTHS } from "./helpers/settings-section";
import { shortTargets, sidewaysOverflow } from "./helpers/settings-section-checks";
import { E2E_BASE } from "./helpers/test-server";
import { VIDEO_ON } from "./video-evidence";

hermetic(test);
// The suite seeds the old tabs layout in every browser; here «nobody chose» has to be true.
test.use({ video: VIDEO_ON, storageState: { cookies: [], origins: [] } });

const INTERFACE = { "X-Topics-Action-Origin": "interface" };
const TYPES = ["decide", "broken", "quota", "look", "finished"];

async function setServer(request: APIRequestContext, data: Record<string, unknown>) {
  expect((await request.put(`${E2E_BASE}/api/app-settings`, { headers: INTERFACE, data })).ok()).toBe(true);
}
const serverSettings = async (request: APIRequestContext) =>
  (await (await request.get(`${E2E_BASE}/api/app-settings`)).json() as { settings: Record<string, unknown> }).settings;
const finishedOnMac = async (request: APIRequestContext) =>
  (await (await request.get(`${E2E_BASE}/api/notifications/preferences`)).json() as { types: Array<{ type: string; mac: boolean }> })
    .types.find((t) => t.type === "finished")!.mac;
const textSize = (page: Page) => page.evaluate(() => (JSON.parse(localStorage.getItem("app-settings") ?? "{}") as { fontSize?: number }).fontSize ?? 13);
const slider = (page: Page) => page.getByTestId("settings-pane").locator('[data-setting="fontSize"]').getByRole("slider");

/** Moves the text size with the real control and waits for the server to have it. */
async function chooseTextSize(page: Page, from: number, to: number) {
  await openPlace(page, "appearance");
  await slider(page).focus();
  const put = page.waitForResponse((r) => r.url().includes("/api/ui-state/settings") && r.request().method() === "PUT" && r.ok() && (r.request().postData() ?? "").includes(`"fontSize":${to}`));
  for (let i = from; i !== to; i += Math.sign(to - from)) await page.keyboard.press(to > from ? "ArrowRight" : "ArrowLeft");
  await expect(slider(page)).toHaveAttribute("aria-valuenow", String(to));
  await put;
}

const pickFile = (page: Page, content: string | Buffer) => page.getByTestId("settings-import-file")
  .setInputFiles({ name: "settings.json", mimeType: "application/json", buffer: Buffer.from(content) });
const fileOf = (settings: Record<string, unknown>) => JSON.stringify({ format: "topics-settings", version: 1, settings });
const rows = (page: Page) => page.locator('[data-testid^="import-row-"]');

// Inside a file nothing is restored, and the cleanup rule is a file the database reset never touches: each case starts
// from a known text size (the app saves it a second late, so the case before may not have) and from a cleanup switched off.
test.beforeEach(async ({ request }) => {
  expect((await request.put(`${E2E_BASE}/api/ui-state/settings`, { data: { fontSize: 13 } })).ok()).toBe(true);
  expect((await request.put(`${E2E_BASE}/api/media-cleanup`, { data: { enabled: false, proofDays: 3, videoDays: 1, dedupe: true, junkFolders: true } })).ok()).toBe(true);
});

test.afterEach(async ({ request }) => {
  await setServer(request, { finishedSeenAfterHours: null, dockCount: null });
  await request.put(`${E2E_BASE}/api/notifications/preferences`, {
    headers: INTERFACE,
    data: { types: TYPES, patch: { mac: true, phone: true, sound: { on: true, id: "classic", volume: 50, repeat: 1, quietHours: null } } },
  });
});

test("SETPAGE-14: a change is counted, listed with the value of before, and goes back", async ({ page }) => {
  await goToApp(page);
  await openPlace(page, "changed");
  await expect(page.getByTestId("settings-changed-none")).toBeVisible();
  await expect(page.getByTestId("settings-nav-changed")).toHaveCount(0);

  await chooseTextSize(page, 13, 15);
  await expect(page.getByTestId("settings-nav-changed-count")).toHaveText("1");
  await expect(page.getByTestId("settings-nav-appearance-changed")).toHaveText("1 cambiata");
  await page.getByTestId("settings-nav-changed").click();
  await expect(page.getByTestId("changed-value-fontSize")).toHaveText("15 px");

  // The name leads to the setting.
  await page.getByTestId("changed-open-fontSize").click();
  await expect(page.getByTestId("settings-pane")).toHaveAttribute("data-place", "appearance");
  await expect(page.getByTestId("settings-pane").locator('[data-setting="fontSize"]')).toHaveAttribute("data-lit", "true");

  await page.getByTestId("settings-nav-changed").click();
  await expect(page.getByTestId("changed-fontSize").getByRole("button", { name: "Torna a 13 px" })).toHaveText("Torna a 13 px");
  await page.getByTestId("changed-fontSize").getByRole("button", { name: "Torna a 13 px" }).click();
  await expect(page.getByTestId("settings-changed-none")).toBeVisible();
  await expect(page.getByTestId("settings-nav-changed")).toHaveCount(0);
  expect(await textSize(page)).toBe(13);
});

test("SETPAGE-14c: the longest value of before stays whole on the phone: its button goes under the name, across the row", async ({ page, request }) => {
  await setServer(request, { dockCount: "needs-you", finishedSeenAfterHours: 24 });
  for (const width of [375, 390, 1440]) {
    await page.setViewportSize({ width, height: width === 1440 ? 900 : 812 });
    await goToApp(page);
    await openPlace(page, "changed");
    const measure = (id: string, name: string) => page.getByTestId(`changed-${id}`).evaluate((row, label) => {
      const button = [...row.querySelectorAll("button")].find((b) => b.textContent === label)!;
      const text = document.createRange(); text.selectNodeContents(button.lastChild!);
      const [r, b, n] = [row, button, row.querySelector('[data-testid^="changed-open-"]')!].map((el) => el.getBoundingClientRect());
      const css = getComputedStyle(row);
      return {
        lines: new Set([...text.getClientRects()].map((c) => Math.round(c.top))).size,
        cut: button.scrollWidth > button.clientWidth + 1,
        under: b!.top >= n!.bottom,
        // Two storeys at most: the value now stays on the line of the name.
        valueBeside: row.querySelector('[data-testid^="changed-value-"]')!.getBoundingClientRect().top < n!.bottom,
        spare: Math.round(r!.width - parseFloat(css.paddingLeft) - parseFloat(css.paddingRight) - b!.width),
      };
    }, name);
    await expect(page.getByTestId("changed-dockCount")).toBeVisible();
    const long = await measure("dockCount", "Torna a Tutto ciò che è acceso");
    expect(long, `${width}`).toMatchObject({ lines: 1, cut: false, valueBeside: true, under: width < 768 });
    if (width < 768) expect(long.spare, `${width}: across the row`).toBeLessThanOrEqual(1);
    expect(await measure("finishedSeen", "Torna a Mai"), `${width}: a short one stays beside`).toMatchObject({ lines: 1, cut: false, under: false });
  }
});

test("SETPAGE-15: export, change, import: nothing moves before «Apply», and «Undo» puts it back", async ({ page, request }) => {
  await goToApp(page);
  await chooseTextSize(page, 13, 15);
  await openPlace(page, "help/transfer");
  const saving = page.waitForEvent("download");
  await page.getByTestId("settings-export").click();
  const download = await saving;
  expect(download.suggestedFilename()).toMatch(/^topics-settings-\d{4}-\d{2}-\d{2}\.json$/);
  const exported = await readFile((await download.path())!, "utf8");
  expect(JSON.parse(exported)).toMatchObject({ format: "topics-settings", version: 1, settings: { fontSize: 15, finishedSeen: 0 } });

  // Three places change after the export: this device, the server's settings, the notices.
  await chooseTextSize(page, 15, 17);
  await setServer(request, { finishedSeenAfterHours: 24 });
  expect((await request.put(`${E2E_BASE}/api/notifications/preferences/finished`, { headers: INTERFACE, data: { mac: false } })).ok()).toBe(true);

  const writes: string[] = [];
  page.on("request", (r) => { if (r.method() === "PUT" && /\/api\/(notifications\/preferences|app-settings)/.test(r.url())) writes.push(new URL(r.url()).pathname); });

  await openPlace(page, "help/transfer");
  await pickFile(page, exported);
  await expect(rows(page)).toHaveCount(3);
  await expect(page.getByTestId("import-now-fontSize")).toHaveText("17 px");
  await expect(page.getByTestId("import-next-fontSize")).toHaveText("15 px");
  // Nothing has moved yet.
  expect(writes).toEqual([]);
  expect(await textSize(page)).toBe(17);
  expect((await serverSettings(request)).finishedSeenAfterHours).toBe(24);

  await page.getByTestId("settings-import-apply").click();
  await expect(page.getByTestId("settings-import-done")).toContainText("Cambiate 3 impostazioni.");
  expect(await textSize(page)).toBe(15);
  expect((await serverSettings(request)).finishedSeenAfterHours).toBeNull();
  expect(await finishedOnMac(request)).toBe(true);
  // One write for the notices, one for the server's settings: one signature each with a key registered.
  expect(writes.sort()).toEqual(["/api/app-settings", "/api/notifications/preferences"]);

  await page.getByTestId("settings-import-undo").click();
  await expect(page.getByTestId("settings-import-undone")).toBeVisible();
  expect(await textSize(page)).toBe(17);
  expect((await serverSettings(request)).finishedSeenAfterHours).toBe(24);
  expect(await finishedOnMac(request)).toBe(false);
});

test("SETPAGE-15b: a file from outside: what costs more is unticked, the rest is said, a huge file is refused", async ({ page }) => {
  await goToApp(page);
  await openPlace(page, "help/transfer");
  await pickFile(page, fileOf({ mediaCleanup: true, copiesFolder: "/tmp/elsewhere", fontSize: "huge", "noticeSound.decide": "own" }));
  await expect(rows(page)).toHaveCount(1);
  await expect(page.getByTestId("import-tick-mediaCleanup")).toHaveAttribute("aria-checked", "false");
  await expect(page.getByTestId("import-why-mediaCleanup")).toHaveText("Non spuntata: fa cancellare di più.");
  // How many in words, their names only under the pointer: a name of the code is not for reading.
  await expect(page.getByTestId("settings-import-unknown")).toHaveText("1 voce che qui non esiste, saltata.");
  await expect(page.getByTestId("settings-import-unknown")).toHaveAttribute("data-tip", "copiesFolder");
  await expect(page.getByTestId("settings-import-refused")).toContainText("Testo");
  await expect(page.getByTestId("settings-import-sound")).toContainText("Classico");
  await expect(page.getByTestId("settings-import-apply")).toBeDisabled();

  await page.getByTestId("settings-import-dismiss").click();
  await expect(rows(page)).toHaveCount(0);
  await pickFile(page, Buffer.alloc(70_000, " "));
  await expect(page.getByTestId("settings-import-problem")).toContainText("troppo grande");
  await pickFile(page, "not a file of ours");
  await expect(page.getByTestId("settings-import-problem")).toContainText("Non riesco a leggere");
});

for (const [width, height] of WIDTHS) {
  test.describe(`at ${width}`, () => {
    test.use({ viewport: { width, height }, hasTouch: width < 1000, isMobile: width < 500 });
    test("SETPAGE-14b: the list and the review fit, fingers have 44px, axe finds nothing", async ({ page, request }) => {
      await setServer(request, { finishedSeenAfterHours: 24 });
      await goToApp(page);
      await measureSection(page, "changed", width, async () => {
        await expect(page.getByTestId("changed-finishedSeen")).toBeVisible();
      });
      await measureSection(page, "help", width, async () => {
        await pickFile(page, fileOf({ finishedSeen: 72, fast: true, mediaCleanup: true, "noticeSound.decide": "own", "a-name-nobody-knows-and-rather-long": 1 }));
        await expect(rows(page)).toHaveCount(3);
      });
      expect(await sidewaysOverflow(page)).toEqual([]);
      if (width < 1000) expect(await shortTargets(page)).toEqual([]);
    });
  });
}
