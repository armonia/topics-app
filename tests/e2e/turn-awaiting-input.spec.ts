/**
 * La striscia di attività quando il turno è fermo su una DOMANDA.
 *
 * Il guasto vero, riportato dall'umano come «resta in loading»: un turno
 * parcheggiato su `ask_user_question` resta `partial` — ed è corretto, il
 * processo dell'agente è vivo e aspetta — ma la riga sotto il messaggio
 * continuava a fare la sua parte di lavoro in corso: puntino che pulsa, frase
 * di fatica che ruota ogni pochi secondi, shimmer. Chi guarda legge «sto
 * elaborando» e aspetta, mentre la palla è sua da mezz'ora.
 *
 * Cosa copre: che appena un tool passa in `waiting_for_input` la striscia
 * cambi stato e testo, e che al passaggio a `success` torni quella di prima —
 * cioè che lo stato d'attesa non si incolli addosso al turno che riparte.
 *
 * Il cronometro invece CAMBIA POSTO. Mentre si lavora sta in riga e corre.
 * Quando la domanda parcheggia il turno sparisce da lì — anche fermo, un
 * numero accanto a «in attesa della tua risposta» si legge come il tempo che
 * stai facendo perdere — e scende nella striscia di chiusura, dove sta in un
 * messaggio finito, col lavoro fatto finora e la spiegazione nel tooltip.
 */
import { test, expect } from "./fixtures/test-fixtures";
import { goToApp, openTopic } from "./helpers";
import { createTopic, deleteTopic, resetPaneStore } from "./helpers/api-fixtures";
import { attentionUpdated, stageAttention } from "./helpers/attention";
import { interceptWebSocket } from "./helpers/ws-helpers";
import { hermetic } from "./fixtures/hermetic";
import { WORK_LINE } from "./helpers/chat-work";

hermetic(test);

test.describe("Striscia di attività · turno in attesa di risposta", () => {
  let topicId: string;
  let topicName: string;
  let sessionKey: string;

  test.beforeAll(async ({ request }) => {
    topicName = `awaiting-input-${Date.now()}`;
    const t = await createTopic(request, topicName);
    topicId = t.id;
    // Il sessionKey lo assegna il server: leggerlo invece di ricostruirlo fa sì
    // che un cambio di convenzione rompa il test in modo evidente, invece di
    // fargli iniettare frame che nessuno raccoglie (verde vuoto).
    const res = await request.get(`/api/topics`, { ignoreHTTPSErrors: true });
    const body = await res.json();
    const found = (body.topics ?? {})[topicId];
    if (!found?.sessionKey) throw new Error("la topic non ha sessionKey: il test non può iniettare i frame");
    sessionKey = found.sessionKey;
  });

  test.afterAll(async ({ request }) => {
    if (topicId) await deleteTopic(request, topicId).catch(() => {});
  });

  test.beforeEach(async ({ request }) => {
    await resetPaneStore(request, [topicId]);
  });

  test("dice «Aspetta la tua risposta», non una frase di lavoro in corso", async ({ page, chatPage }) => {

    test.info().annotations.push({ type: "spec", description: "CHAT-WAIT-01" });
    // The bench's server never opened this turn: without its word the window takes it for over.
    await page.route("**/api/topics/streaming", (r) => r.fulfill({ json: { sessions: [{ topicId, sessionKey, state: "streaming" }] } }));
    const ws = await interceptWebSocket(page);
    await goToApp(page);
    await page.keyboard.press("Escape");
    // La storia della sessione arriva DOPO l'apertura e riscrive
    // `messages[sessionKey]`: un frame iniettato prima verrebbe cancellato da
    // quella risposta. L'attesa si arma PRIMA di aprire la topic, altrimenti la
    // risposta è già passata quando ci mettiamo in ascolto.
    const history = page
      .waitForResponse((r) => r.url().includes("/history/"), { timeout: 20_000 })
      // Se la storia è già passata prima che ci mettessimo in ascolto va bene
      // lo stesso: l'attesa serve a non farsi cancellare il frame, non è il
      // soggetto del test.
      .catch(() => null);
    await openTopic(page, new RegExp(topicName));
    await chatPage.messageInput.waitFor({ state: "visible", timeout: 15_000 });
    await history;

    // Il turno arriva dal FILO, non da un invio locale: `handleStreamEvent`
    // scarta ogni `stream:*` per una sessione che ha un SSE locale aperto (il
    // ramo lo processa già dalla risposta HTTP), quindi mandare il messaggio da
    // qui renderebbe muti i frame iniettati subito dopo. È anche il caso reale
    // più vicino: la domanda comparsa in una finestra mentre il turno l'ha
    // avviato un'altra.
    ws.send({ type: "stream:start", sessionKey, topicId, messageId: "msg_awaiting_e2e" });

    const strip = page.getByTestId("chat-streaming-indicator").first();
    await expect(strip).toBeVisible({ timeout: 15_000 });
    // Stato di partenza: lavoro in corso, nessun marcatore d'attesa.
    await expect(strip).not.toHaveAttribute("data-waiting", "true");

    const toolCallId = "toolu_ask_e2e";
    ws.send({
      type: "stream:tool_call",
      sessionKey,
      topicId,
      // The server stamps every call: asked four seconds into the turn.
      toolCall: { id: toolCallId, name: "mcp__topics__ask_user_question", args: {}, status: "running", startedAt: Date.now() + 4_000 },
    });
    ws.send({
      type: "stream:tool_user_input_required",
      sessionKey,
      topicId,
      toolCallId,
      schema: {
        kind: "questions",
        questions: [
          { question: "Quale strada?", header: "Strada", options: [{ label: "A" }, { label: "B" }], multiSelect: false },
        ],
      },
    });

    await expect(strip).toHaveAttribute("data-waiting", "true", { timeout: 10_000 });
    await expect(page.getByTestId("turn-phrase").first()).toHaveText("Aspetta la tua risposta");
    // Accanto alla frase d'attesa NON resta nessun numero: anche fermo, un
    // cronometro lì si legge come il tempo che stai facendo perdere, e la
    // domanda diventa un conto alla rovescia. L'umano l'ha detto quattro volte.
    await expect(page.getByTestId("turn-timer")).toHaveCount(0);
    // Il lavoro fatto finora non sparisce: scende nella striscia di chiusura,
    // dove sta in un messaggio finito, e lì è FERMO — durante un'attesa ogni
    // millisecondo nuovo è attesa, e l'attesa si sottrae.
    const durata = page.getByTestId("message-duration").last();
    await expect(durata).toBeVisible({ timeout: 10_000 });
    await expect(durata).toHaveAttribute("title", /il tempo della tua risposta non conta/);
    const primaLettura = await durata.textContent();
    await page.waitForTimeout(2_200);
    expect(await durata.textContent()).toBe(primaLettura);

    // La domanda si chiude ⇒ il turno riparte davvero, e la striscia deve
    // tornare quella di prima. Senza questo, lo stato d'attesa resterebbe
    // incollato al resto del turno.
    ws.send({
      type: "stream:tool_result",
      sessionKey,
      topicId,
      toolCallId,
      status: "success",
      result: "ok",
    });
    await expect(strip).not.toHaveAttribute("data-waiting", "true", { timeout: 10_000 });
    await expect(page.getByTestId("turn-phrase").first()).not.toHaveText("Aspetta la tua risposta");
    // A domanda chiusa il cronometro TORNA in riga, e conta il LAVORO con
    // l'attesa sottratta: il tempo che ci ha messo l'umano non diventa merito
    // o colpa dell'agente.
    const timer = page.getByTestId("turn-timer").first();
    await expect(timer).toBeVisible({ timeout: 10_000 });
    await expect(timer).toHaveAttribute("data-clock", "worked");
    await expect(timer).toHaveAttribute("title", /Lavorato/);
  });

  test("parcheggiato su una domanda, il turno si CHIUDE come un messaggio finito", async ({ page, chatPage }) => {
    // Il seguito della lamentela: «mi dà fastidio che non finisce in maniera
    // standard, è diverso rispetto a un messaggio che si chiude». Era vero —
    // il turno in attesa restava a mezz'aria: nessuna striscia di chiusura, e
    // i numeri in un formato tutto suo dentro la riga di attività. Ora sotto
    // ci va la STESSA striscia del messaggio finito, coi numeri di adesso.
    const ws = await interceptWebSocket(page);
    await goToApp(page);
    await page.keyboard.press("Escape");
    const history = page
      .waitForResponse((r) => r.url().includes("/history/"), { timeout: 20_000 })
      .catch(() => null);
    await openTopic(page, new RegExp(topicName));
    await chatPage.messageInput.waitFor({ state: "visible", timeout: 15_000 });
    await history;

    ws.send({ type: "stream:start", sessionKey, topicId, messageId: "msg_awaiting_footer_e2e" });
    // La bolla dev'esserci: i numeri si scrivono SULLA riga del messaggio (è la
    // correzione stessa — prima vivevano in uno stato locale della striscia e
    // chi montava dopo il frame non li vedeva più).
    await expect(page.getByTestId("chat-streaming-indicator").first()).toBeVisible({ timeout: 15_000 });
    // I numeri arrivano dal server già accumulati, come nel turno vero.
    ws.send({
      type: "stream:usage",
      sessionKey,
      topicId,
      calls: 7,
      promptTokens: 1_000_000,
      completionTokens: 12_000,
      costCents: 42, quotaPct: 0.42,
      cacheReadTokens: 900_000,
      cacheCreationTokens: 40_000,
      cacheCreation1hTokens: 0,
    });

    const footer = page.getByTestId("message-meta-footer").last();
    const inlineUsage = page.getByTestId("turn-usage");
    // Mentre lavora: numeri in riga, nessuna striscia di chiusura.
    await expect(inlineUsage.first()).toBeVisible({ timeout: 15_000 });
    await expect(footer).toHaveCount(0);

    const toolCallId = "toolu_ask_footer_e2e";
    ws.send({
      type: "stream:tool_call",
      sessionKey,
      topicId,
      toolCall: { id: toolCallId, name: "mcp__topics__ask_user_question", args: {}, status: "running" },
    });
    ws.send({
      type: "stream:tool_user_input_required",
      sessionKey,
      topicId,
      toolCallId,
      schema: {
        kind: "questions",
        questions: [
          { question: "Quale strada?", header: "Strada", options: [{ label: "A" }, { label: "B" }], multiSelect: false },
        ],
      },
    });

    // The question parks the turn: its closing row appears, one line like a finished message's.
    // At rest the duration and the consumption as a share of the week, never dollars.
    await expect(footer).toBeVisible({ timeout: 10_000 });
    await expect(footer.getByTestId("message-usage")).toHaveText("≈0,42% sett.");
    await expect(footer).not.toContainText("$");
    // The account of the figures is one click away: 900k of the 1M read came from the cache.
    await footer.getByTestId("message-figures").click();
    const detail = page.getByTestId("message-meta-detail");
    await expect(detail).toContainText(/Riletti dalla cache\s*900[.,]?000/);
    await expect(detail).toContainText(/Token prodotti\s*12[.,]?000/);
    await page.keyboard.press("Escape");
    await expect(detail).toHaveCount(0);
    // E i numeri NON sono più anche in riga: detti due volte sarebbero rumore.
    await expect(inlineUsage).toHaveCount(0);

    // Evidenza durevole: la riga d'attesa E la striscia di chiusura sotto,
    // nella stessa immagine — è il confronto che la lamentela chiedeva.
    await page.getByTestId("chat-streaming-indicator").first()
      .screenshot({ path: "test-results/turno-in-attesa-chiusura.png" });

    // Arriva la risposta ⇒ il turno riparte: la chiusura sparisce e i numeri
    // tornano in riga. Se restasse, un turno che lavora sembrerebbe finito.
    ws.send({ type: "stream:tool_result", sessionKey, topicId, toolCallId, status: "success", result: "ok" });
    await expect(footer).toHaveCount(0, { timeout: 10_000 });
    await expect(inlineUsage.first()).toBeVisible();

    // Un frame di consumo PARZIALE non deve cancellare quello che sapevamo:
    // scriverli tutti a scatola chiusa azzerava i campi mancanti, e la striscia
    // di fine turno spariva del tutto (nessuna durata, nessun token, nessun
    // prezzo → il footer non disegna niente). Qui arriva un frame con i soli
    // token letti: la quota e lo scorporo di prima devono sopravvivere.
    ws.send({ type: "stream:usage", sessionKey, topicId, calls: 8, promptTokens: 1_100_000 });
    await expect(page.getByTestId("turn-consumption").first()).toHaveText("≈0,42% sett.");

    // E a turno FINITO la striscia di chiusura c'è, coi numeri.
    ws.send({ type: "stream:end", sessionKey, topicId, messageId: "msg_awaiting_footer_e2e" });
    await expect(footer).toBeVisible({ timeout: 10_000 });
    await expect(footer).toContainText("≈0,42% sett.");
  });

  test("@covers CHAT-WAIT-01 a 390 il conto del turno in attesa non copre la barra dell'obiettivo", async ({ page, request, chatPage }) => {
    // Reported from the phone on 09/12: the token breakdown of the closing
    // strip was drawn OVER the goal bar. The strip wraps at this width, and
    // the row holding it had a fixed height: the extra lines left the box and
    // landed on the goal below.
    test.info().annotations.push({ type: "spec", description: "CHAT-WAIT-01" });
    await page.setViewportSize({ width: 390, height: 844 });
    await request.put(`/api/topics/${topicId}/goal`, {
      data: { content: "Una foto profilo generata da zero, con la sola LUT di colore" },
    });
    const ws = await interceptWebSocket(page);
    await goToApp(page);
    await page.keyboard.press("Escape");
    const history = page
      .waitForResponse((r) => r.url().includes("/history/"), { timeout: 20_000 })
      .catch(() => null);
    await openTopic(page, new RegExp(topicName));
    await chatPage.messageInput.waitFor({ state: "visible", timeout: 15_000 });
    await history;

    ws.send({ type: "stream:start", sessionKey, topicId, messageId: "msg_awaiting_narrow_e2e" });
    await expect(page.getByTestId("chat-streaming-indicator").first()).toBeVisible({ timeout: 15_000 });
    ws.send({
      type: "stream:usage", sessionKey, topicId, calls: 9,
      promptTokens: 315_000, completionTokens: 4_000, costCents: 133,
      cacheReadTokens: 156_000, cacheCreationTokens: 20_000, cacheCreation1hTokens: 0,
    });
    const toolCallId = "toolu_ask_narrow_e2e";
    ws.send({
      type: "stream:tool_call", sessionKey, topicId,
      toolCall: { id: toolCallId, name: "mcp__topics__ask_user_question", args: {}, status: "running" },
    });
    ws.send({
      type: "stream:tool_user_input_required", sessionKey, topicId, toolCallId,
      schema: { kind: "questions", questions: [{ question: "Quale strada?", header: "Strada", options: [{ label: "A" }, { label: "B" }], multiSelect: false }] },
    });

    const split = page.getByTestId("message-usage").last();
    await expect(split).toBeVisible({ timeout: 10_000 });
    const bar = page.locator(WORK_LINE);
    await expect(bar).toBeVisible({ timeout: 10_000 });
    await split.scrollIntoViewIfNeeded();
    // The box of EVERY piece of the strip, not only the breakdown: the whole
    // strip must stay clear of the goal.
    const footer = page.getByTestId("message-meta-row").last();
    const f = (await footer.boundingBox())!;
    const s = (await split.boundingBox())!;
    const b = (await bar.boundingBox())!;
    expect(f.y + f.height).toBeLessThanOrEqual(b.y);
    expect(s.y + s.height).toBeLessThanOrEqual(b.y);
    await page.screenshot({ path: "test-results/turno-in-attesa-390-obiettivo.png" });

    // And between 640 and 767, where a viewport breakpoint at `sm` left the
    // fixed box back on: the rule follows the content, not the viewport.
    await page.setViewportSize({ width: 700, height: 844 });
    await split.scrollIntoViewIfNeeded();
    const f2 = (await footer.boundingBox())!;
    const b2 = (await bar.boundingBox())!;
    expect(f2.y + f2.height).toBeLessThanOrEqual(b2.y);

    ws.send({ type: "stream:end", sessionKey, topicId, messageId: "msg_awaiting_narrow_e2e" });
    await request.delete(`/api/topics/${topicId}/goal`).catch(() => {});
  });

  test("fuori dalla chat il segnale dice «ferma», non «sta lavorando»", async ({ page, chatPage }) => {
    // Il seguito del guasto sopra, un livello più in là: dentro la chat la
    // striscia diceva la verità, ma la riga in sidebar e la tab continuavano a
    // mostrare l'onda del turno che macina. Chi non ha la chat davanti — cioè
    // il caso in cui la domanda serve DAVVERO — non aveva modo di sapere che
    // la palla era sua.
    // The bench's server never opened this turn: without its word the window takes it for over.
    let turn: "streaming" | "waiting" = "streaming";
    await page.route("**/api/topics/streaming", (r) => r.fulfill({ json: { sessions: [{ topicId, sessionKey, state: turn }] } }));
    const ws = await interceptWebSocket(page);
    await goToApp(page);
    await page.keyboard.press("Escape");
    const history = page
      .waitForResponse((r) => r.url().includes("/history/"), { timeout: 20_000 })
      .catch(() => null);
    await openTopic(page, new RegExp(topicName));
    await chatPage.messageInput.waitFor({ state: "visible", timeout: 15_000 });
    await history;

    ws.send({ type: "stream:start", sessionKey, topicId, messageId: "msg_awaiting_signal_e2e" });
    // The tier is the server's attention state (notifications-redesign): the
    // turn's start is `working`, the question it asks `needs-you(question)`.
    // Staged as the chat route and the ask bridge write them.
    await stageAttention(ws, attentionUpdated(`topic:${topicId}`, { state: "working" }));

    // Il turno lavora: c'è almeno un indicatore, e nessuno di essi è in attesa.
    const working = page.locator('[data-loader-state="working"]');
    const waiting = page.locator('[data-loader-state="waiting"]');
    await expect(working.first()).toBeVisible({ timeout: 15_000 });
    await expect(waiting).toHaveCount(0);

    const toolCallId = "toolu_ask_signal_e2e";
    turn = "waiting";
    ws.send({
      type: "stream:tool_call",
      sessionKey,
      topicId,
      toolCall: { id: toolCallId, name: "mcp__topics__ask_user_question", args: {}, status: "running" },
    });
    ws.send({
      type: "stream:tool_user_input_required",
      sessionKey,
      topicId,
      toolCallId,
      schema: {
        kind: "questions",
        questions: [
          { question: "Quale strada?", header: "Strada", options: [{ label: "A" }, { label: "B" }], multiSelect: false },
        ],
      },
    });

    await stageAttention(ws, attentionUpdated(`topic:${topicId}`, { state: "needs-you", reason: "question", detail: "Quale strada?" }));

    // Il glifo si ferma e il tooltip lo dice a parole. Nessun indicatore deve
    // restare sull'onda: se ne sopravvivesse uno, una superficie mentirebbe
    // mentre l'altra dice il vero — che è peggio di mentire e basta.
    await expect(waiting.first()).toBeVisible({ timeout: 10_000 });
    await expect(working).toHaveCount(0);
    await expect(waiting.first()).toHaveAttribute("title", /in attesa (di una|della) tua risposta/i);

    // A domanda chiusa si torna a lavorare, e con essa l'onda.
    turn = "streaming";
    ws.send({
      type: "stream:tool_result",
      sessionKey,
      topicId,
      toolCallId,
      status: "success",
      result: "ok",
    });
    await stageAttention(ws, attentionUpdated(`topic:${topicId}`, { state: "working" }));
    await expect(waiting).toHaveCount(0, { timeout: 10_000 });
    await expect(working.first()).toBeVisible();
  });
});
