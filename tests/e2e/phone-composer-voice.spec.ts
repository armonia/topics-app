/**
 * The phone's composer: hold the microphone to talk (CHAT-VOICE-HOLD-01) and
 * the words on a row of their own (CHAT-FIELD-03).
 *
 * The microphone is a fake of `getUserMedia` and `MediaRecorder`, so both
 * engines run the same journey and every track that opens can be counted
 * closed. The finger is a real touch where the engine lets one be sent
 * (Chromium), pointer events of the mouse elsewhere.
 *
 * @covers CHAT-VOICE-HOLD-01, CHAT-FIELD-03
 */
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { hermetic } from "./fixtures/hermetic";
import { createTopic, deleteTopic, resetPaneStore } from "./helpers/api-fixtures";
import { seedMessage } from "./helpers/seed-messages";
import { recordChat } from "./helpers/newtab-field";
import { VIDEO_ON } from "./video-evidence";

hermetic(test);
test.use({ video: VIDEO_ON });

const NAME = "Campo del telefono " + Date.now();
const SPOKEN = "Parole dette a voce";
let topicId = "";

test.beforeAll(async ({ request }) => {
  topicId = (await createTopic(request, NAME)).id;
  const sessionKey = `topic:${topicId.slice(0, 8)}`;
  let parentId: string | undefined;
  for (let i = 0; i < 12; i++) {
    const u = await seedMessage(request, { sessionKey, role: "user", content: `Domanda ${i + 1}: quanto manca alla consegna?`, parentId });
    parentId = (await seedMessage(request, { sessionKey, role: "assistant", content: `Risposta ${i + 1}: domani alle 9, resta solo la revisione.`, parentId: u.id })).id;
  }
});
test.afterAll(async ({ request }) => { if (topicId) await deleteTopic(request, topicId); });
test.beforeEach(async ({ request }) => { await resetPaneStore(request, [topicId]); });

type Mic = { delay: number; opened: number; live: number };

async function fakeMicrophone(page: Page) {
  await page.addInitScript(() => {
    const mic = { delay: 0, opened: 0, live: 0 };
    (window as unknown as { __mic: typeof mic }).__mic = mic;
    const getUserMedia = async () => {
      await new Promise((r) => setTimeout(r, mic.delay));
      let open = true;
      mic.opened += 1;
      mic.live += 1;
      const track = { kind: "audio", addEventListener() {}, stop() { if (open) { open = false; mic.live -= 1; } } };
      return { getTracks: () => [track], getAudioTracks: () => [track] };
    };
    class Recorder {
      static isTypeSupported = () => true;
      state = "inactive";
      mimeType = "audio/webm";
      ondataavailable: ((e: { data: Blob }) => void) | null = null;
      onstop: (() => void) | null = null;
      start() { this.state = "recording"; }
      stop() {
        this.state = "inactive";
        setTimeout(() => { this.ondataavailable?.({ data: new Blob([new Uint8Array(4096)]) }); this.onstop?.(); }, 0);
      }
    }
    Object.defineProperty(navigator, "mediaDevices", { value: { getUserMedia }, configurable: true });
    Object.defineProperty(window, "MediaRecorder", { value: Recorder, configurable: true, writable: true });
  });
  await page.route("**/api/stt/capabilities", (r) => r.fulfill({ json: { available: true, provider: "e2e", model: "stub", providers: [], language: null } }));
  await page.route("**/api/stt", (r) => r.fulfill({ json: { transcript: SPOKEN, provider: "e2e", model: "stub" } }));
}

const mic = (page: Page) => page.evaluate(() => (window as unknown as { __mic: Mic }).__mic);

async function openChat(page: Page) {
  await page.addInitScript(() => localStorage.setItem("topics-mobile-drawer-collapsed", "1"));
  await page.goto(`/?topic=${topicId}`);
  await expect(page.getByTestId("composer-voice")).toBeVisible({ timeout: 20_000 });
  await expect(page.getByTestId("chat-scroll-container").getByText("Risposta 12:", { exact: false }).first()).toBeInViewport({ timeout: 20_000 });
}

/** A finger on the glass: CDP touch on Chromium, the mouse's pointer elsewhere. */
async function finger(page: Page) {
  const cdp = page.context().browser()!.browserType().name() === "chromium" ? await page.context().newCDPSession(page) : null;
  const box = (await page.getByTestId("composer-voice").boundingBox())!;
  const at = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  return {
    async down() {
      if (cdp) await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [at] });
      else { await page.mouse.move(at.x, at.y); await page.mouse.down(); }
    },
    async slide(dx: number, dy = 0) {
      for (let step = 1; step <= 6; step++) {
        const p = { x: at.x + (dx * step) / 6, y: at.y + (dy * step) / 6 };
        if (cdp) await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [p] });
        else await page.mouse.move(p.x, p.y);
      }
    },
    async up() {
      if (cdp) await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
      else await page.mouse.up();
    },
    // One protocol trip for both ends: on a loaded machine two of them are
    // further apart than a tap lasts, and the app rightly reads a hold.
    async tap() {
      if (!cdp) return page.mouse.click(at.x, at.y);
      await Promise.all([this.down(), this.up()]);
    },
  };
}

/** Speaking: until the recording's own clock says a second has gone by. */
const spoken = (page: Page) => expect(page.getByTestId("recording-bar")).toContainText(/0:0[1-9]/);
// DELIBERATE FIXED WAIT: the claim is that for this long nothing happens (or that a finger was down this long).
const forAWhile = (page: Page, ms: number) => page.waitForTimeout(ms);

const shot = async (page: Page, name: string) => {
  const dir = process.env.WORK_SHOT_DIR;
  if (dir) await page.screenshot({ path: join(dir, `${name}-${page.viewportSize()!.width}-${test.info().project.name}.png`) });
};

for (const [width, height] of [[390, 844], [375, 812]] as const) {
  test.describe(`phone ${width}`, () => {
    test.use({ viewport: { width, height }, hasTouch: true, isMobile: true });

    test(`hold and release sends one message (${width})`, async ({ page }) => {
      await fakeMicrophone(page);
      const chat = await recordChat(page);
      await openChat(page);
      const f = await finger(page);
      await f.down();
      await expect(page.getByTestId("recording-bar")).toBeVisible();
      await spoken(page);
      await shot(page, "tenuto");
      await f.up();
      await expect.poll(() => chat.sent.length, { timeout: 15_000 }).toBe(1);
      expect(chat.sent[0]).toContain(SPOKEN);
      await expect(page.getByTestId("recording-bar")).toHaveCount(0);
      expect((await mic(page)).live).toBe(0);
      expect(await page.evaluate(() => window.getSelection()?.toString() ?? ""), "a long press selects nothing").toBe("");
    });

    test(`sliding away sends nothing, and it shows (${width})`, async ({ page }) => {
      await fakeMicrophone(page);
      const chat = await recordChat(page);
      await openChat(page);
      const f = await finger(page);
      await f.down();
      await spoken(page);
      await f.slide(-40);
      await expect(page.getByTestId("recording-bar")).not.toHaveAttribute("data-slid-away");
      await f.slide(-130);
      await expect(page.getByTestId("recording-bar")).toHaveAttribute("data-slid-away", "");
      await expect(page.getByTestId("recording-bar")).toContainText("Rilascia per annullare");
      await shot(page, "scorri-via");
      await f.up();
      await expect(page.getByTestId("recording-bar")).toHaveCount(0);
      await expect.poll(async () => (await mic(page)).live).toBe(0);
      await forAWhile(page, 600);
      expect(chat.sent).toHaveLength(0);
    });

    test(`a tap records hands free, with Cancel and Stop (${width})`, async ({ page }) => {
      await fakeMicrophone(page);
      const chat = await recordChat(page);
      await openChat(page);
      const voice = page.getByTestId("composer-voice");
      const f = await finger(page);
      await f.tap();
      await expect(voice).toHaveAttribute("data-voice-mode", "latched");
      await expect(voice).toHaveText("Ferma");
      await expect(page.getByTestId("composer-voice-cancel")).toBeVisible();
      await forAWhile(page, 800);
      await expect(voice, "the tap's own click does not stop it").toHaveAttribute("data-voice-mode", "latched");
      await shot(page, "mani-libere");
      await page.getByTestId("composer-voice-cancel").tap();
      await expect(voice).toHaveAttribute("data-voice-mode", "idle");
      await expect.poll(async () => (await mic(page)).live).toBe(0);
      expect(chat.sent).toHaveLength(0);

      await voice.tap();
      await expect(voice).toHaveAttribute("data-voice-mode", "latched");
      await spoken(page);
      await voice.tap();
      await expect.poll(() => chat.sent.length, { timeout: 15_000 }).toBe(1);
      expect((await mic(page)).live).toBe(0);
    });

    test(`the finger up before the microphone is ready sends nothing (${width})`, async ({ page }) => {
      await fakeMicrophone(page);
      const chat = await recordChat(page);
      await openChat(page);
      await page.evaluate(() => { (window as unknown as { __mic: Mic }).__mic.delay = 1500; });
      const f = await finger(page);
      await f.down();
      await forAWhile(page, 700);
      await f.up();
      await expect(page.getByText("Il microfono non era ancora pronto. Riprova.")).toBeVisible();
      await expect(page.getByTestId("recording-bar")).toHaveCount(0);
      await expect.poll(async () => (await mic(page)).opened, { timeout: 5_000 }).toBe(1);
      expect((await mic(page)).live, "it opened after the release and was closed").toBe(0);
      expect(chat.sent).toHaveLength(0);
    });

    test(`the app going to the background while held sends nothing (${width})`, async ({ page }) => {
      await fakeMicrophone(page);
      const chat = await recordChat(page);
      await openChat(page);
      const f = await finger(page);
      await f.down();
      await spoken(page);
      await page.evaluate(() => {
        Object.defineProperty(document, "visibilityState", { value: "hidden", configurable: true });
        document.dispatchEvent(new Event("visibilitychange"));
      });
      await expect(page.getByText("Registrazione interrotta, non inviata.")).toBeVisible();
      await expect.poll(async () => (await mic(page)).live).toBe(0);
      await f.up();
      await forAWhile(page, 600);
      expect(chat.sent).toHaveLength(0);
    });

    test(`Enter and Space act like the tap (${width})`, async ({ page }) => {
      await fakeMicrophone(page);
      const chat = await recordChat(page);
      await openChat(page);
      const voice = page.getByTestId("composer-voice");
      await voice.press("Enter");
      await expect(voice).toHaveAttribute("data-voice-mode", "latched");
      await spoken(page);
      await voice.press("Space");
      await expect.poll(() => chat.sent.length, { timeout: 15_000 }).toBe(1);
      expect((await mic(page)).live).toBe(0);
    });

    test(`the words take a row of their own, and the chat stays at its end (${width})`, async ({ page }) => {
      await fakeMicrophone(page);
      await openChat(page);
      const field = page.getByTestId("chat-message-input");
      const row = page.getByTestId("composer-row");
      const voice = page.getByTestId("composer-voice");
      const add = page.getByTestId("composer-add-menu");
      const box = async (l: typeof field) => (await l.boundingBox())!;
      const fromEnd = () => page.getByTestId("chat-scroll-container").evaluate((el) => {
        const s = el.querySelector<HTMLElement>("[data-virtuoso-scroller]") ?? (el as HTMLElement);
        return Math.round(s.scrollHeight - s.scrollTop - s.clientHeight);
      });

      // Nobody writing: one row, and opening the chat did not take the caret.
      await expect(field).not.toBeFocused();
      const one = await box(field);
      expect(Math.abs(one.y + one.height / 2 - (await box(voice)).y - (await box(voice)).height / 2)).toBeLessThan(4);
      await shot(page, "riposo");

      await field.evaluate((el) => { (el as HTMLElement & { __same?: boolean }).__same = true; });
      await field.tap();
      await expect(field).toBeFocused();
      const two = await box(field);
      const under = await box(voice);
      expect(two.y + two.height, "the words are above the buttons").toBeLessThanOrEqual(under.y + 1);
      expect(two.width, "and as wide as the card").toBeGreaterThan(width - 40);
      expect((await box(add)).y).toBeGreaterThanOrEqual(two.y + two.height - 1);
      await expect.poll(fromEnd, { message: "the last message stays at the foot" }).toBeLessThanOrEqual(2);
      await shot(page, "cursore");

      await field.pressSequentially("C");
      await expect(page.locator('[data-composer-action="send"]')).toBeVisible();
      expect(await box(field), "the first letter moves nothing").toEqual(two);
      await field.pressSequentially("iao mondo");
      await field.evaluate((el: HTMLTextAreaElement) => el.setSelectionRange(2, 5));

      // A tap on «+» keeps the caret, so nothing folds under the finger.
      await add.tap();
      await expect(page.getByTestId("composer-attach-file")).toBeVisible();
      await page.keyboard.press("Escape");
      expect(await field.evaluate((el: HTMLTextAreaElement) => [(el as HTMLTextAreaElement & { __same?: boolean }).__same, el.selectionStart, el.selectionEnd])).toEqual([true, 2, 5]);

      // Something in it and no caret: still two rows.
      await field.blur();
      expect((await box(field)).width).toBeGreaterThan(width - 40);

      // Long text grows to about half the pane, then scrolls.
      await field.fill(Array.from({ length: 40 }, (_, i) => `riga ${i + 1}`).join("\n"));
      const pane = (await page.getByTestId("chat-scroll-container").boundingBox())!;
      await expect.poll(async () => (await box(field)).height).toBeGreaterThan(140);
      expect((await box(field)).height).toBeLessThanOrEqual(pane.height / 2 + 2);
      expect(await field.evaluate((el) => el.scrollHeight > el.clientHeight + 1)).toBe(true);
      await shot(page, "testo-lungo");

      await field.fill("");
      await field.blur();
      await expect(voice).toBeVisible();
      await expect.poll(async () => (await box(row)).height).toBeLessThan(64);
      await expect.poll(fromEnd).toBeLessThanOrEqual(2);
    });

    test(`with the caret in the field, a tap above the card still lands (${width})`, async ({ page }) => {
      await page.route(`**/api/topics/${topicId}/live-work`, (r) => r.fulfill({ json: { rows: [
        { kind: "agent", id: "w1", name: "Foto per le schede", runtime: "cli", state: "working", preview: "Edit: Photo.tsx", startedAt: new Date().toISOString() },
      ] } }));
      await fakeMicrophone(page);
      await openChat(page);
      await page.getByTestId("chat-message-input").tap();
      await expect(page.getByTestId("composer-row")).toHaveAttribute("data-writing", "");
      // The tap takes the caret: folding before the click would move the target.
      await page.getByTestId("chat-work-toggle").tap();
      await expect(page.getByTestId("chat-work-sheet")).toBeVisible();
    });

    test(`a reload with a draft is on two rows from the first frame (${width})`, async ({ page }) => {
      await fakeMicrophone(page);
      await openChat(page);
      await page.getByTestId("chat-message-input").fill("Una bozza lasciata a meta");
      await page.getByTestId("chat-message-input").blur();
      await page.addInitScript(() => {
        const seen: boolean[] = [];
        (window as unknown as { __stacked: boolean[] }).__stacked = seen;
        const look = () => {
          const field = document.querySelector('[data-testid="chat-message-input"]')?.getBoundingClientRect();
          const add = document.querySelector('[data-testid="composer-add-menu"]')?.getBoundingClientRect();
          if (field && add && field.height > 0) seen.push(add.top >= field.bottom - 1);
          if (seen.length < 60) requestAnimationFrame(look);
        };
        requestAnimationFrame(look);
      });
      await page.reload();
      await expect.poll(() => page.evaluate(() => (window as unknown as { __stacked: boolean[] }).__stacked.length), { timeout: 20_000 }).toBeGreaterThan(10);
      expect(await page.evaluate(() => (window as unknown as { __stacked: boolean[] }).__stacked.filter((s) => !s).length), "frames drawn on one row").toBe(0);
      await expect(page.getByTestId("chat-message-input")).toHaveValue("Una bozza lasciata a meta");
      await shot(page, "bozza-ricarico");
    });
  });
}

for (const [width, height, touch] of [[834, 1112, true], [1440, 900, false]] as const) {
  test.describe(`wide ${width}`, () => {
    test.use({ viewport: { width, height }, hasTouch: touch, isMobile: false });

    test(`one row with the caret and with words, as before (${width})`, async ({ page }) => {
      await fakeMicrophone(page);
      await openChat(page);
      const field = page.getByTestId("chat-message-input");
      const add = page.getByTestId("composer-add-menu");
      const sameRow = async () => {
        const [f, a] = [(await field.boundingBox())!, (await add.boundingBox())!];
        expect(Math.abs(f.y + f.height - a.y - a.height), "the words and «+» share a row").toBeLessThan(4);
      };
      await sameRow();
      await field.click();
      await sameRow();
      await field.fill("Ciao");
      await sameRow();
      await shot(page, "largo");
    });
  });
}

// A mouse in a narrow window: here the caret comes by itself, and the pane becomes active on the press itself.
test.describe("a narrow window with a mouse", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: false, isMobile: false });

  for (const [hand, delay] of [["a quick click", 0], ["a button held as long as a hand holds it", 180]] as const) {
    test(`the first click above the card lands: ${hand}`, async ({ page }) => {
      test.info().annotations.push({ type: "spec", description: "CHAT-FIELD-03" });
      await page.route(`**/api/topics/${topicId}/live-work`, (r) => r.fulfill({ json: { rows: [
        { kind: "agent", id: "w1", name: "Foto per le schede", runtime: "cli", state: "working", preview: "Edit: Photo.tsx", startedAt: new Date().toISOString() },
      ] } }));
      // Not by its address, which would make the pane the active one: on a new device nothing is, and this press does it.
      await page.addInitScript(() => localStorage.setItem("topics-mobile-drawer-collapsed", "1"));
      await page.goto("/");
      await expect(page.getByTestId("composer-voice")).toBeVisible({ timeout: 20_000 });
      await page.getByTestId("chat-work-toggle").click({ delay });
      await expect(page.getByTestId("chat-work-sheet")).toBeVisible();
    });
  }
});
