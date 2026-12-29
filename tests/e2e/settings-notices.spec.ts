/**
 * Channel and sound of each notice type, chosen on the Settings page: saved on
 * the server, found again after a reload, and silent until «Listen» is pressed.
 *
 * @covers NOTIF-ROUTE-04
 */
import { expect, test, type Page } from "@playwright/test";
import { hermetic } from "./fixtures/hermetic";
import { goToApp } from "./helpers";
import { E2E_BASE } from "./helpers/test-server";
import { VIDEO_ON } from "./video-evidence";

hermetic(test);
test.use({ video: VIDEO_ON });

async function openNotifications(page: Page): Promise<void> {
  await page.evaluate(() => {
    window.location.hash = "#impostazioni/notifications";
    window.dispatchEvent(new CustomEvent("topics:open-utility", { detail: { type: "settings" } }));
  });
  await expect(page.getByTestId("notice-sound-finished")).toBeEnabled();
}

test.afterEach(async ({ request }) => {
  await request.put(`${E2E_BASE}/api/notifications/preferences/finished`, {
    headers: { "X-Topics-Action-Origin": "interface" },
    data: { mac: true, phone: true, sound: { on: true, id: "classic" } },
  });
});

test("NOTIF-ROUTE-04: the sound chosen stays after a reload and plays only on «Listen»", async ({ page }) => {
  await page.addInitScript(() => {
    const w = window as unknown as { __tones: number };
    w.__tones = 0;
    const start = OscillatorNode.prototype.start;
    OscillatorNode.prototype.start = function (when?: number) { w.__tones++; start.call(this, when); };
  });
  const tones = () => page.evaluate(() => (window as unknown as { __tones: number }).__tones);
  await goToApp(page);
  await openNotifications(page);

  const sound = page.getByTestId("notice-sound-finished");
  await sound.click();
  await page.getByRole("option", { name: /Low|Grave/ }).click();
  await expect(sound).toContainText(/Low|Grave/);
  await page.getByTestId("notice-phone-finished").click();
  await expect(page.getByTestId("notice-phone-finished")).toHaveAttribute("aria-checked", "false");
  expect(await tones(), "a sound started by itself").toBe(0);

  await page.getByTestId("notice-listen-finished").click();
  await expect.poll(tones).toBe(1);

  await page.reload();
  await goToApp(page);
  await openNotifications(page);
  await expect(sound).toContainText(/Low|Grave/);
  await expect(page.getByTestId("notice-phone-finished")).toHaveAttribute("aria-checked", "false");
  expect(await tones(), "a sound started by itself after the reload").toBe(0);

  await sound.click();
  await page.getByRole("option", { name: /No sound|Nessun suono/ }).click();
  await expect(page.getByTestId("notice-listen-finished")).toBeDisabled();
});
