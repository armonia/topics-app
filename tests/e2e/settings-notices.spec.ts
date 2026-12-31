/**
 * WHERE EACH NOTICE ARRIVES, AND ITS SOUND: the choices are made with the real
 * controls and read back after a reload, and nothing sounds unless pressed.
 *
 * @covers NOTIF-ROUTE-04, NOTIF-ROUTE-05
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
  await expect(page.getByTestId("notice-sound-classic")).toBeEnabled();
}

/** Counts what would be heard: every audio context opened, every source and media element started. */
async function countSounds(page: Page): Promise<() => Promise<{ contexts: number; starts: number }>> {
  await page.addInitScript(() => {
    const heard = { contexts: 0, starts: 0 };
    (window as unknown as { __heard: typeof heard }).__heard = heard;
    window.AudioContext = new Proxy(window.AudioContext, { construct: (Real, args) => { heard.contexts++; return new Real(...args); } });
    const { start } = AudioBufferSourceNode.prototype;
    AudioBufferSourceNode.prototype.start = function (...args) { heard.starts++; start.apply(this, args); };
    const { play } = HTMLMediaElement.prototype;
    HTMLMediaElement.prototype.play = function () { heard.starts++; return play.call(this); };
  });
  return () => page.evaluate(() => ({ ...(window as unknown as { __heard: { contexts: number; starts: number } }).__heard }));
}

/** A stereo WAV of a plain tone, at a rate that is not the one Topics keeps. */
function toneFile(name: string, seconds: number) {
  const rate = 48_000, frames = seconds * rate, data = Buffer.alloc(44 + frames * 4);
  data.write("RIFF", 0); data.writeUInt32LE(36 + frames * 4, 4); data.write("WAVEfmt ", 8); data.writeUInt32LE(16, 16);
  data.writeUInt16LE(1, 20); data.writeUInt16LE(2, 22); data.writeUInt32LE(rate, 24); data.writeUInt32LE(rate * 4, 28);
  data.writeUInt16LE(4, 32); data.writeUInt16LE(16, 34); data.write("data", 36); data.writeUInt32LE(frames * 4, 40);
  for (let i = 0; i < frames; i++) {
    const v = Math.round(8000 * Math.sin(i / 17) * (1 - i / frames));
    data.writeInt16LE(v, 44 + i * 4); data.writeInt16LE(v, 46 + i * 4);
  }
  return { name, mimeType: "audio/wav", buffer: data };
}

test.afterEach(async ({ request }) => {
  for (const type of ["decide", "finished"]) {
    await request.put(`${E2E_BASE}/api/notifications/preferences/${type}`, {
      headers: { "X-Topics-Action-Origin": "interface" },
      data: { mac: true, phone: true, sound: { on: true, id: "classic" } },
    });
  }
});

test("NOTIF-ROUTE-04: the sound chosen stays after a reload, and plays once, only when its card is pressed", async ({ page }) => {
  const heard = await countSounds(page);
  await goToApp(page);
  await openNotifications(page);

  await page.getByTestId("notice-pick-finished").click();
  await page.getByTestId("notice-phone-finished").click();
  await expect(page.getByTestId("notice-phone-finished")).toHaveAttribute("aria-checked", "false");
  const cards = page.getByTestId("notice-sounds").getByRole("radio");
  await expect(cards).toHaveCount(10);
  // Every waveform is drawn, and the pointer crosses every card.
  await expect(cards.locator("svg rect").first()).toBeVisible();
  for (const card of await cards.all()) await card.hover();
  await page.getByTestId("notice-sound-classic").focus();
  await page.keyboard.press("ArrowLeft");
  await expect(page.getByTestId("notice-sound-steps")).toBeFocused();
  expect(await heard(), "a sound started without a press").toEqual({ contexts: 0, starts: 0 });
  await expect(page.getByTestId("notice-sound-classic")).toHaveAttribute("aria-checked", "true");

  await page.getByTestId("notice-sound-beacon").click();
  await expect(page.getByTestId("notice-sound-beacon")).toHaveAttribute("aria-checked", "true");
  await expect(page.getByTestId("notice-chosen-finished")).toHaveText(/Beacon|Faro/);
  await expect(page.getByTestId("notice-chosen-decide")).toHaveText(/Classic|Classico/);
  expect(await heard()).toEqual({ contexts: 1, starts: 1 });

  await page.reload();
  await goToApp(page);
  await openNotifications(page);
  await expect(page.getByTestId("notice-chosen-finished")).toHaveText(/Beacon|Faro/);
  await expect(page.getByTestId("notice-phone-finished")).toHaveAttribute("aria-checked", "false");
  await page.getByTestId("notice-pick-finished").click();
  await expect(page.getByTestId("notice-sound-beacon")).toHaveAttribute("aria-checked", "true");

  await page.getByTestId("notice-sound-none").click();
  await expect(page.getByTestId("notice-chosen-finished")).toHaveText(/No sound|Nessun suono/);
  expect(await heard(), "a sound started by itself after the reload").toEqual({ contexts: 0, starts: 0 });
});

test("NOTIF-ROUTE-05: a file too long is refused with what to do, a short one stays after a reload", async ({ page }) => {
  const heard = await countSounds(page);
  await goToApp(page);
  await openNotifications(page);
  const file = page.getByTestId("notice-own-file");
  const says = page.getByTestId("notice-own-file-says");

  await file.setInputFiles(toneFile("Long.wav", 6));
  await expect(says).toHaveText(/more than 5 seconds: trim it|più di 5 secondi: taglialo/);
  await file.setInputFiles({ name: "photo.mp3", mimeType: "audio/mpeg", buffer: Buffer.from("not audio at all") });
  await expect(says).toHaveText(/cannot be read|Non si riesce a leggere/);
  await expect(page.getByTestId("notice-sound-own")).toHaveCount(0);
  await expect(page.getByTestId("notice-sound-classic")).toHaveAttribute("aria-checked", "true");

  await file.setInputFiles(toneFile("My bell.wav", 1));
  const own = page.getByTestId("notice-sound-own");
  await expect(own).toHaveAttribute("aria-checked", "true");
  await expect(own).toContainText("My bell");
  await expect(says).toHaveText(/Up to 5 seconds|Fino a 5 secondi/);
  expect(await heard(), "giving a file played it").toEqual({ contexts: 0, starts: 0 });

  await page.reload();
  await goToApp(page);
  await openNotifications(page);
  await expect(own).toHaveAttribute("aria-checked", "true");
  await expect(page.getByTestId("notice-chosen-decide")).toHaveText("My bell");
  await expect(own.locator("svg rect")).toHaveCount(34);
  await own.click();
  await expect.poll(heard).toEqual({ contexts: 1, starts: 1 });
});
