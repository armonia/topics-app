/**
 * dictation-hermetic.spec.ts — dettatura con STT intercettato.
 *
 * PERCHE' ESISTE. `dictation-real-mic.spec.ts` prova l'intera catena col motore
 * STT vero: quella spec e' preziosa ma non puo' girare nel gate PR (il server di
 * test gira senza chiavi e senza modelli, il provider risponde 401, la cascata
 * non ha nessun ripiego, la trascrizione non arriva mai — rosso fisso). Percio'
 * vive in NIGHTLY_ONLY_SPECS.
 *
 * Questa spec prova la meta' che la suite PR non copriva: che il testo
 * trascritto entri nel composer AL CURSORE, senza mangiare quello che c'era. La
 * trascrizione e' intercettata a livello HTTP (page.route su /api/stt), quindi
 * il testo esatto e' deterministico e asseribile — e non dipende da nessun
 * modello che non controlliamo. L'audio che arriva al confine e' vero (prodotto
 * dal device finto di Chromium), quindi la catena fino al POST e' identica a
 * quella di produzione.
 *
 * COSA SI VERIFICA
 *   1. ⌘⇧D apre il microfono (banner visibile).
 *   2. Il testo dettato (risposta finta dell'STT) entra nel composer.
 *   3. Entra AL CURSORE — non in coda, non all'inizio — con «prima» e «dopo»
 *      intatti attorno.
 *   4. ⌘⇧R registra una nota vocale: il testo arriva nella bolla, non il
 *      percorso del file.
 *
 * @covers CHAT-04
 */
import { resolve } from "path";
import type { Page } from "@playwright/test";
import { test, expect } from "./fixtures/test-fixtures";
import { goToApp, openTopic } from "./helpers";
import { createTopic, deleteTopic, resetPaneStore } from "./helpers/api-fixtures";
import { hermetic } from "./fixtures/hermetic";

hermetic(test);

/** Il device finto di Chromium deve produrre segnale: senza il file WAV il
 *  microfono erogherebbe il beep a 440 Hz, che va bene perche' la trascrizione
 *  e' intercettata. Il WAV e' il DEVICE — non il contenuto asserito. */
const SPOKEN_WAV = resolve(__dirname, "fixtures/audio/spoken-phrase.wav");

/** Frase che lo stub STT restituisce: deterministica e verificabile. */
const STUB_TRANSCRIPT = "git rebase --onto main";

test.use({
  launchOptions: {
    args: [
      "--use-fake-ui-for-media-stream",
      "--use-fake-device-for-media-stream",
      `--use-file-for-fake-audio-capture=${SPOKEN_WAV}`,
      "--autoplay-policy=no-user-gesture-required",
    ],
  },
  permissions: ["microphone", "clipboard-read", "clipboard-write"],
});

test.describe.configure({ timeout: 90_000 });

/**
 * Intercetta /api/stt/capabilities e /api/stt per rendere il test ermetico.
 * Il device audio e' finto ma vero (produce campioni reali), quindi il POST
 * contiene un file audio con dei byte — si verifica che il body non sia vuoto.
 */
/** Byte count of each POST /api/stt seen by the stub. */
const sttBodyBytes: number[] = [];

async function stubStt(page: Page, transcript: string) {
  await page.route("**/api/stt/capabilities", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        available: true,
        provider: "e2e-stub",
        model: "stub",
        providers: [],
        language: null,
      }),
    }),
  );

  await page.route("**/api/stt", async (route) => {
    // Never assert inside the handler: a throw here leaves the request
    // unanswered and the composer never receives the transcript. Playwright 1.60
    // may report no buffer for a streamed Blob body, so fall back to the header.
    const request = route.request();
    const buffered = request.postDataBuffer()?.length ?? 0;
    const declared = Number(request.headers()["content-length"] ?? 0);
    sttBodyBytes.push(Math.max(buffered, declared));
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ transcript, provider: "e2e-stub", model: "stub" }),
    });
  });
}

test.describe.serial("Dettatura ermetica — cursore e testo esatto", () => {
  test.use({ viewport: { width: 1280, height: 800 } });

  let topicId: string;
  let topicName: string;

  test.beforeAll(async ({ request }) => {
    topicName = `dictation-hermetic-${Date.now()}`;
    const t = await createTopic(request, topicName);
    topicId = t.id;
  });

  test.afterAll(async ({ request }) => {
    if (topicId) await deleteTopic(request, topicId).catch(() => {});
  });

  test.beforeEach(async ({ request }) => {
    await resetPaneStore(request, [topicId]);
  });

  test("⌘⇧D: il testo trascritto entra nel composer AL CURSORE", async ({ page, chatPage }) => {
    await stubStt(page, STUB_TRANSCRIPT);

    await goToApp(page);
    await openTopic(page, topicName);

    const composer = chatPage.messageInput;
    await composer.waitFor({ state: "visible", timeout: 10_000 });
    await composer.click();

    // Il cursore in MEZZO a del testo gia' scritto. E' il cuore dell'asserzione:
    // una dettatura che si limita ad accodare passerebbe un semplice «contiene»
    // e sbaglierebbe comunque il punto di inserimento.
    await composer.fill("prima dopo");
    for (let i = 0; i < 4; i++) await composer.press("ArrowLeft"); // caret fra «prima » e «dopo»

    await page.keyboard.press("Meta+Shift+D");

    // Il banner conferma che getUserMedia ha aperto il microfono e MediaRecorder
    // e' partito. Lo stub risponde «e2e-stub».
    const banner = page.locator('[data-testid="dictation-banner"]');
    await expect(banner).toBeVisible({ timeout: 15_000 });
    await expect(banner).toContainText(/e2e-stub/i);

    // Stopping at once yields a header-only blob that the app discards on purpose
    // (below MIN_VOICE_BLOB_BYTES): wait for the banner clock to reach 0:01 first.
    await expect(banner.getByText(/^0:0[1-9]$/)).toBeVisible({ timeout: 15_000 });

    // La stessa scorciatoia chiude la dettatura e spedisce il blob al server.
    await page.keyboard.press("Meta+Shift+D");
    await expect(banner).toBeHidden({ timeout: 15_000 });

    // Il testo esatto e' verificabile perche' e' lo stub a rispondere.
    await expect(composer).toHaveValue(new RegExp(STUB_TRANSCRIPT.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i"), { timeout: 30_000 });

    // AL CURSORE, non in coda: «prima <detto> dopo».
    const value = await composer.inputValue();
    expect(value.startsWith("prima "), `il testo non inizia con «prima »: "${value}"`).toBe(true);
    expect(value.trimEnd().endsWith("dopo"), `il testo non finisce con «dopo»: "${value}"`).toBe(true);
    expect(value).not.toBe("prima dopo");
    // The recorder must have produced audio (a muted stream posts zero bytes).
    expect(sttBodyBytes.length, "no POST /api/stt reached the stub").toBeGreaterThan(0);
    expect(Math.max(...sttBodyBytes), "POST /api/stt arrived without a body: the microphone produced no audio").toBeGreaterThan(0);
  });

  test("⌘⇧R: la nota vocale porta il TESTO detto nella bolla, non il path", async ({ page, chatPage }) => {
    await stubStt(page, STUB_TRANSCRIPT);

    // Ferma la risposta del chat per tenere la bolla utente visibile: il client
    // ricarica la storia dal server dopo lo stream, e senza questo il POST
    // non arriva mai (il server di test non ha un provider chat).
    await page.route("**/api/chat", async (route) => {
      if (route.request().method() !== "POST") return route.fallback();
      await new Promise<void>((r) => setTimeout(r, 60_000));
      await route.fulfill({
        status: 200,
        headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" },
        body: "data: [DONE]\n\n",
      });
    });

    await goToApp(page);
    await openTopic(page, topicName);
    await chatPage.messageInput.waitFor({ state: "visible", timeout: 10_000 });
    await chatPage.messageInput.click();

    await page.keyboard.press("Meta+Shift+R");

    // La barra rossa di registrazione e' la prova che getUserMedia e' aperto.
    const recordingBar = page.getByText("Registrazione", { exact: true });
    await expect(recordingBar).toBeVisible({ timeout: 15_000 });

    // The bar shows as soon as the recorder starts, before it has produced any
    // data. Stopping right then yields a header-only blob, which the app discards
    // on purpose (with a toast) instead of sending: on a slow runner that was the
    // flake. The clock reaching 0:01 means the recorder has run for a second.
    await expect(page.getByText(/^0:0[1-9]$/)).toBeVisible({ timeout: 15_000 });

    // Chiude la registrazione e spedisce al server.
    await page.keyboard.press("Meta+Shift+R");

    // La bolla: il testo detto (dalla risposta stub), non il segnaposto.
    const bubble = page.locator('[data-testid="message-content-user"]').last();
    await expect(bubble).toContainText(new RegExp(STUB_TRANSCRIPT.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i"), { timeout: 30_000 });
    await expect(bubble).not.toContainText("[Voice message:");

    // Il lettore audio nella bolla: il testo serve all'agente, l'audio
    // all'umano che si rilegge.
    await expect(bubble.locator('[data-testid="voice-player"]')).toBeVisible({ timeout: 15_000 });
  });
});
