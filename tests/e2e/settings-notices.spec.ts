/**
 * WHERE EACH NOTICE ARRIVES, AND ITS SOUND: the choices are made with the real
 * controls and read back after a reload, and nothing sounds unless pressed.
 *
 * @covers NOTIF-ROUTE-03, NOTIF-ROUTE-04, NOTIF-ROUTE-05, NOTIF-ROUTE-06, NOTIF-ROUTE-07, SETPAGE-01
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
  await request.put(`${E2E_BASE}/api/notifications/preferences`, {
    headers: { "X-Topics-Action-Origin": "interface" },
    data: { types: ["decide", "broken", "quota", "look", "finished"], patch: { mac: true, phone: true, sound: { on: true, id: "classic", volume: 50, repeat: 1, quietHours: null } } },
  });
  // «Ring again» is for «decide» alone, so it goes back on its own.
  await request.put(`${E2E_BASE}/api/notifications/preferences/decide`, { headers: { "X-Topics-Action-Origin": "interface" }, data: { sound: { againMin: null } } });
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

test("NOTIF-ROUTE-04b: the picture above shows the notice where the chosen type arrives", async ({ page }) => {
  await goToApp(page);
  await openNotifications(page);
  const scene = page.getByTestId("notice-scene");
  await expect(scene).toHaveAttribute("data-phone", "true");
  await page.getByTestId("notice-pick-finished").click();
  await expect(scene).toContainText(/Menu della settimana|Menu of the week/);
  await page.getByTestId("notice-phone-finished").click();
  await expect(scene).toHaveAttribute("data-phone", "false");
  await expect(scene).toContainText(/Sul telefono non arriva|does not arrive on the phone/);
  // All off at once: nothing arrives outside the bell, and the choices are kept.
  await page.getByTestId("notif-enabled").click();
  await expect(scene).toHaveAttribute("data-computer", "false");
  await expect(page.getByTestId("notice-mac-finished")).toHaveAttribute("aria-checked", "true");
  await expect(page.getByTestId("notice-test").getByRole("button")).toBeDisabled();
  await page.getByTestId("notif-enabled").click();
  await expect(scene).toHaveAttribute("data-computer", "true");
});

test("NOTIF-ROUTE-03b: a test goes to the kind of device picked and says how it went", async ({ page }) => {
  const asked: unknown[] = [];
  await page.route("**/api/notifications/test", async (route) => { asked.push(route.request().postDataJSON()); await route.continue(); });
  await goToApp(page);
  await openNotifications(page);
  const says = page.getByTestId("notice-test-says");
  const send = page.getByTestId("notice-test");
  await expect(says).toHaveText(/solo ai tuoi dispositivi|only your own devices/);
  await send.getByRole("button").click();
  await send.getByRole("menuitem", { name: /telefono|phone/ }).click();
  await expect(says).toHaveText(/Nessun telefono è iscritto|No phone is subscribed/);
  expect(asked).toEqual([{ type: "decide", channel: "phone" }]);
  // A channel off for this type cannot be picked.
  await page.getByTestId("notice-phone-decide").click();
  await send.getByRole("button").click();
  await expect(send.getByRole("menuitem", { name: /telefono|phone/ })).toBeDisabled();
  await expect(send.getByRole("menuitem", { name: /computer/ })).toBeEnabled();
});

test("SETPAGE-01j: on a phone there is one title, with the section's name and one arrow back to the index", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await goToApp(page);
  await openNotifications(page);
  const title = page.getByTestId("phone-title-row");
  await expect(title.getByTestId("mobile-pane-title-text")).toHaveText(/^(Notifiche|Notifications)$/);
  await expect(page.getByTestId("settings-back")).toHaveCount(1);
  await expect(title.getByTestId("nav-back")).toHaveCount(0);
  // The page's own heading stays for who listens to it, and takes no room.
  const heading = await page.getByTestId("settings-pane").getByRole("heading", { level: 1 }).boundingBox();
  expect(heading!.height).toBeLessThanOrEqual(1);
  await title.getByTestId("settings-back").click();
  await expect(page.getByTestId("settings-pane")).toHaveAttribute("data-place", "index");
  await expect(title.getByTestId("mobile-pane-title-text")).toHaveText(/^(Impostazioni|Settings)$/);
  await expect(title.getByTestId("nav-back")).toHaveCount(1);
  await page.getByTestId("settings-nav-devices").click();
  await expect(title.getByTestId("mobile-pane-title-text")).toHaveText(/^(Dispositivi|Devices)$/);
});

test("NOTIF-ROUTE-06: volume and repeats start as they always were, make no noise while they move, and stay", async ({ page }) => {
  const heard = await countSounds(page);
  await goToApp(page);
  await openNotifications(page);
  const slider = page.getByTestId("notice-volume").getByRole("slider");
  await expect(slider).toHaveAttribute("aria-valuenow", "50");
  await expect(page.getByTestId("notice-repeat-1")).toHaveAttribute("aria-checked", "true");
  await expect(page.getByTestId("notice-quiet")).toHaveAttribute("aria-checked", "false");
  const writes: unknown[] = [];
  page.on("request", (r) => { if (r.method() === "PUT" && r.url().endsWith("/api/notifications/preferences")) writes.push(r.postDataJSON()); });
  await slider.hover();
  await slider.focus();
  for (let i = 0; i < 4; i++) await page.keyboard.press("ArrowLeft");
  await expect(slider).toHaveAttribute("aria-valuenow", "30");
  await page.getByTestId("notice-listen").hover();
  await expect.poll(() => writes).toEqual([{ types: ["decide", "broken", "quota", "look", "finished"], patch: { sound: { volume: 30 } } }]);
  await page.getByTestId("notice-repeat-3").click();
  await expect(page.getByTestId("notice-repeat-3")).toHaveAttribute("aria-checked", "true");
  expect(await heard(), "moving the volume made a sound").toEqual({ contexts: 0, starts: 0 });
  await page.getByTestId("notice-listen").click();
  await expect.poll(async () => (await heard()).starts, "pressed: it sounds as many times as chosen").toBe(3);
  await page.reload();
  await expect(slider).toHaveAttribute("aria-valuenow", "30");
  await expect(page.getByTestId("notice-repeat-3")).toHaveAttribute("aria-checked", "true");
  await page.getByTestId("notice-pick-finished").click();
  await expect(slider, "one volume for all").toHaveAttribute("aria-valuenow", "30");
  await expect(page.getByTestId("notice-repeat-1"), "the repeats are the type's own").toHaveAttribute("aria-checked", "true");
});

test("NOTIF-ROUTE-06e: the quiet hours say who sounds all the same, and follow this device's clock", async ({ page }) => {
  await goToApp(page);
  await openNotifications(page);
  await page.getByTestId("notice-quiet").click();
  const says = page.getByTestId("notice-quiet-says");
  await expect(says).toContainText(/22:00.*8:00.*(suona lo stesso: «Decidi tu»|sound all the same: «Decide»)/);
  await page.getByTestId("notice-quiet-from").click();
  await page.getByRole("option", { name: "23:00" }).click();
  await expect(says).toContainText("23:00");
  await page.getByTestId("notice-quiet-decide").click();
  await expect(says).toContainText(/non suona niente|nothing sounds/);
  const stored = await (await page.request.get(`${E2E_BASE}/api/notifications/preferences`)).json() as { types: Array<{ sound: { quietHours: unknown } }> };
  // No zone written: this computer keeps the data, and its clock is read each time.
  for (const { sound } of stored.types) expect(sound.quietHours).toEqual({ from: "23:00", to: "08:00", tz: null });
  await page.reload();
  await expect(says).toContainText("23:00");
  await page.getByTestId("notice-quiet").click();
  await expect(page.getByTestId("notice-quiet-window")).toHaveCount(0);
  await expect(page.getByTestId("notice-quiet")).toHaveAttribute("aria-checked", "false");
});

test("NOTIF-ROUTE-06f: on a phone the volume has the whole line to move on", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await goToApp(page);
  await openNotifications(page);
  const rail = await page.getByTestId("notice-volume").getByRole("slider").boundingBox();
  expect(rail!.width).toBeGreaterThan(120);
});

test("NOTIF-ROUTE-07: «Decide» rings once to start with; 5 minutes is chosen and found again after a reload", async ({ page }) => {
  const heard = await countSounds(page);
  await goToApp(page);
  await openNotifications(page);
  const row = page.getByTestId("notice-again");
  await expect(page.getByTestId("notice-again-0")).toHaveAttribute("aria-checked", "true");
  await page.getByTestId("notice-again-5").click();
  await expect(page.getByTestId("notice-again-5")).toHaveAttribute("aria-checked", "true");
  await expect(page.getByTestId("notice-repeat-1"), "how many in a row stays as it was").toHaveAttribute("aria-checked", "true");

  await page.reload();
  await goToApp(page);
  await openNotifications(page);
  await expect(page.getByTestId("notice-again-5")).toHaveAttribute("aria-checked", "true");

  // Only «decide» has it.
  await page.getByTestId("notice-pick-finished").click();
  await expect(row).toHaveCount(0);
  await page.getByTestId("notice-pick-decide").click();
  await page.getByTestId("notice-again-0").click();
  await expect(page.getByTestId("notice-again-0")).toHaveAttribute("aria-checked", "true");
  expect(await heard(), "choosing made a sound").toEqual({ contexts: 0, starts: 0 });
});
