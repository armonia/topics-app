import { expect, type Page, type Route } from "@playwright/test";
import { test } from "./fixtures/chat.fixture";
import { goToApp, openTopic } from "./helpers";
import { createTopic, deleteTopic, resetPaneStore } from "./helpers/api-fixtures";
import { hermetic } from "./fixtures/hermetic";
import { unfoldProfile } from "./helpers/profile-panel";

// Confine ermetico: questo file riparte dalla baseline del globalSetup, non
// dallo stato lasciato dalle spec precedenti. Vedi fixtures/hermetic.ts.
hermetic(test);

// openspec change: chat-fast-mode
//
// Verifies the Fast Mode switch. Since card 2e4d42e3 it is no longer a
// lightning button in the composer row: it is the `session-profile-fast`
// switch in the session profile panel, and the pill shows a lightning only
// when the chat departs from its default profile. We assert:
//   1. The row has no Fast button; the panel has the switch.
//   2. Clicking it flips `aria-checked` and the pill gains its Fast mark.
//   3. The next /api/chat POST carries `fastMode: true` in its body.
//   4. PUT /api/topics/:id fires with `{ fastMode: true }` so the toggle
//      survives refresh + cross-window.
//   5. Fast and Plan are not mutually exclusive — both can be ON at once.
//
// Video output lands in test-results/artifacts/chat-fast-mode-*.

/**
 * Che cosa la CLI dichiara sulla fast mode — deciso QUI, non ereditato.
 *
 * Il ⚡ esiste solo se lo snapshot dei provider NON porta un `reason`
 * (`client/src/lib/fastMode.ts`: un comando che non si può usare non occupa una
 * riga). E quel campo è stato del PROCESSO server, non del database: lo scrive
 * `observeFastMode` alla prima riga che una `claude` vera stampa, e ci resta
 * finché il server non muore. Basta un `POST /api/chat` in una spec qualunque
 * — anche uno che finisce in «Not logged in», misurato — perché da lì in avanti
 * lo snapshot dica `sdk_opt_in_required` e il bottone sparisca per tutti i file
 * che seguono su quel server. `POST /api/test/reset` non lo tocca: ripristina
 * il DB, e questo in DB non c'è.
 *
 * È esattamente com'è andata: verde da solo, rosso nello shard 2 dopo le spec
 * della chat che una sessione vera la lanciano. Il bottone non era rotto — la
 * sua PREMESSA era implicita. Quindi ogni test di questo file la dichiara, sui
 * due canali insieme: lo store è last-write-wins e il frame WS, che arriva dopo
 * la GET, ribalterebbe il mock.
 */
async function dichiaraFastMode(
  page: Page,
  fastMode: { state: string; reason: string | null; costMultiplier: number },
): Promise<void> {
  const snapshot = {
    providers: [{
      name: "claude-code",
      label: "Claude Code",
      status: "ready",
      isDefault: true,
      models: [] as unknown[],
      requirements: [] as unknown[],
      fastMode,
      fetchedAt: "2026-08-07T00:00:00Z",
    }],
    defaultProvider: "claude-code",
    generatedAt: "2026-08-07T00:00:00Z",
  };
  await page.route("**/api/providers/snapshot", (route) =>
    route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(snapshot) }),
  );
  await page.routeWebSocket(/\/ws/, (ws) => {
    const server = ws.connectToServer();
    server.onMessage((msg) => {
      const text = typeof msg === "string" ? msg : "";
      if (text.includes('"providers:snapshot"')) {
        ws.send(JSON.stringify({ type: "providers:snapshot", snapshot }));
        return;
      }
      ws.send(msg);
    });
    ws.onMessage((msg) => server.send(msg));
  });
}

/** La fast mode è servibile: nessun motivo la blocca. */
const FAST_SERVIBILE = { state: "off", reason: null, costMultiplier: 2 } as const;

/** Opens the session profile panel and returns its Fast switch. */
async function openFastSwitch(page: Page) {
  const pill = page.getByTestId("session-profile-pill");
  if ((await pill.getAttribute("aria-expanded")) !== "true") await pill.click();
  const panel = page.getByTestId("session-profile-panel");
  await panel.waitFor({ state: "visible", timeout: 10_000 });
  await unfoldProfile(page);
  return panel.getByTestId("session-profile-fast");
}

test.describe.serial("Chat — Fast Mode toggle", () => {
  let topicId: string;
  let topicName: string;

  test.beforeAll(async ({ request }) => {
    topicName = "Fast Mode E2E " + Date.now();
    const topic = await createTopic(request, topicName);
    topicId = topic.id;
  });

  test.afterAll(async ({ request }) => {
    if (topicId) {
      await deleteTopic(request, topicId);
    }
  });

  // La pillola è per-composer: con le pane dei file precedenti ancora aperte,
  // `data-testid="session-profile-pill"` risolve a più elementi. Reset dello
  // store condiviso al solo topic seminato qui.
  test.beforeEach(async ({ request }) => {
    await resetPaneStore(request, [topicId]);
  });

  test("Fast is a switch in the profile panel, and marks the pill when on", async ({ page }) => {
    test.info().annotations.push({ type: "spec", description: "FAST-MODE-01" });
    await dichiaraFastMode(page, FAST_SERVIBILE);
    await goToApp(page);
    await page.keyboard.press("Escape");
    await openTopic(page, new RegExp(topicName));

    const textarea = page.getByRole("textbox", { name: /Campo del messaggio/ });
    await textarea.waitFor({ state: "visible", timeout: 15_000 });

    // The row lost its lightning button: the old order check (+ / Fast / ring)
    // has nothing to measure any more, Fast lives in the panel.
    const row = page.getByTestId("composer-controls");
    await expect(row.getByTestId("chat-input-fast-mode")).toHaveCount(0);
    await expect(page.getByRole("button", { name: /toggle plan mode/i })).toHaveCount(0);
    await expect(page.getByRole("button", { name: /Allega un file/i })).toHaveCount(0);
    const positions = await Promise.all(
      [addMenu, fastBtn, ringBtn].map(async (loc) => {
        const box = await loc.boundingBox();
        return box?.x ?? -1;
      }),
    );
    // The autonomy picker no longer sits before Fast, so the Fast button now
    // starts the controls row, level with the add menu's left edge.
    expect(positions[0]).toBeGreaterThan(-1);
    expect(positions[1]).toBeLessThan(positions[2]);

    const pill = page.getByTestId("session-profile-pill");
    // Fast off is the default profile here: nothing about it on the pill.
    await expect(pill.getByTestId("session-profile-pill-fast")).toHaveCount(0);

    const fastSwitch = await openFastSwitch(page);
    await expect(fastSwitch).toHaveAttribute("role", "switch");
    await expect(fastSwitch).toHaveAttribute("aria-checked", "false");

    await fastSwitch.click();
    await expect(fastSwitch).toHaveAttribute("aria-checked", "true");
    await expect(pill.getByTestId("session-profile-pill-fast")).toBeVisible();
    await expect(pill).toHaveAttribute("data-fast", "true");

    await fastSwitch.click();
    await expect(fastSwitch).toHaveAttribute("aria-checked", "false");
    await expect(pill.getByTestId("session-profile-pill-fast")).toHaveCount(0);
    await page.keyboard.press("Escape");
  });

  test("sending a message with Fast ON includes fastMode:true in /api/chat body", async ({ page }) => {
    test.info().annotations.push({ type: "spec", description: "FAST-MODE-02" });
    await dichiaraFastMode(page, FAST_SERVIBILE);
    await goToApp(page);
    await page.keyboard.press("Escape");
    await openTopic(page, new RegExp(topicName));

    const textarea = page.getByRole("textbox", { name: /Campo del messaggio/ });
    await textarea.waitFor({ state: "visible", timeout: 15_000 });

    // Capture POST /api/chat body via route interception (must register
    // BEFORE the click). We respond with a minimal SSE so the chat panel
    // doesn't hang.
    const captured: { fastMode?: boolean; planMode?: boolean } = {};
    await page.route(/\/api\/chat$/, async (route: Route) => {
      if (route.request().method() !== "POST") return route.fallback();
      try {
        const body = route.request().postDataJSON();
        captured.fastMode = body?.fastMode;
        captured.planMode = body?.planMode;
      } catch { /* non-JSON body: captured stays undefined and the assertion reports it */ }
      await route.fulfill({
        status: 200,
        headers: { "Content-Type": "text/event-stream" },
        body:
          'data: {"choices":[{"index":0,"delta":{"content":"ok"}}]}\n\n' +
          "data: [DONE]\n\n",
      });
    });

    // Toggle Fast ON, then close the panel to get back to the field.
    const fastSwitch = await openFastSwitch(page);
    await fastSwitch.click();
    await expect(fastSwitch).toHaveAttribute("aria-checked", "true");
    await page.keyboard.press("Escape");

    // Send a message
    await textarea.fill("ciao veloce");
    await textarea.press("Enter");

    // Wait for the request to land
    await expect.poll(() => captured.fastMode, { timeout: 10_000 }).toBe(true);
    expect(captured.planMode).toBeFalsy();
  });

  test("Fast + piano convivono, ma il piano viaggia sull'autonomia", async ({ page }) => {
    test.info().annotations.push({ type: "spec", description: "FAST-MODE-03" });
    // Prima questo test premeva DUE bottoni e si aspettava due flag nello
    // stesso corpo. Il secondo bottone era il «Plan Mode»: un flag per-turno,
    // tenuto in localStorage, che iniettava una richiesta nel prompt e che
    // nessuno faceva rispettare — mentre a quattro bottoni di distanza il
    // livello di autonomia passava `--permission-mode plan` alla CLI. Il flag
    // non parte più dal client: il piano lo accende il livello, server-side
    // (`planModeFor`, provato in server/lib/autonomy-mode.test.ts).
    await dichiaraFastMode(page, FAST_SERVIBILE);
    await goToApp(page);
    await page.keyboard.press("Escape");
    await openTopic(page, new RegExp(topicName));

    const textarea = page.getByRole("textbox", { name: /Campo del messaggio/ });
    await textarea.waitFor({ state: "visible", timeout: 15_000 });

    const captured: { fastMode?: boolean; planMode?: boolean } = {};
    await page.route(/\/api\/chat$/, async (route: Route) => {
      if (route.request().method() !== "POST") return route.fallback();
      try {
        const body = route.request().postDataJSON();
        captured.fastMode = body?.fastMode;
        captured.planMode = body?.planMode;
      } catch { /* non-JSON body: captured stays undefined and the assertion reports it */ }
      await route.fulfill({
        status: 200,
        headers: { "Content-Type": "text/event-stream" },
        body:
          'data: {"choices":[{"index":0,"delta":{"content":"ok"}}]}\n\n' +
          "data: [DONE]\n\n",
      });
    });

    // The picker is gone from the composer: plan mode is no longer chosen here.
    await expect(page.getByTestId("composer-autonomy")).toHaveCount(0);

    // Fast ON (potrebbe già esserlo dal test precedente: è una pagina nuova).
    const fastSwitch = await openFastSwitch(page);
    if ((await fastSwitch.getAttribute("aria-checked")) !== "true") {
      await fastSwitch.click();
    }
    await page.keyboard.press("Escape");

    await textarea.fill("piano + veloce");
    await textarea.press("Enter");

    await expect.poll(() => captured.fastMode, { timeout: 10_000 }).toBe(true);
    // Il client NON manda più `planMode`: se ricomparisse, vorrebbe dire che è
    // tornata la seconda leva.
    expect(captured.planMode).toBeUndefined();
  });

  test("FAST-MODE-04: quando la CLI dice che non si può, la sezione Fast NON c'è", async ({ page }) => {
    test.info().annotations.push({ type: "spec", description: "FAST-MODE-04" });
    // Il caso vero di oggi: le chat girano `claude --print --input-format
    // stream-json`, cioè la via Agent SDK, e la CLI risponde
    // `fast_mode_disabled_reason: "sdk_opt_in_required"`. Prima, con lo stesso
    // clic, il server scambiava il modello con haiku: il toggle faceva una cosa
    // DIVERSA da quella che prometteva, in silenzio.
    await dichiaraFastMode(page, { state: "off", reason: "sdk_opt_in_required", costMultiplier: 2 });

    await goToApp(page);
    await page.keyboard.press("Escape");
    await openTopic(page, new RegExp(topicName));
    await page.getByRole("textbox", { name: /Campo del messaggio/ }).waitFor({ state: "visible", timeout: 15_000 });

    // Non c'è proprio: un comando che non si può usare non occupa una riga.
    await page.getByTestId("session-profile-pill").click();
    const panel = page.getByTestId("session-profile-panel");
    await unfoldProfile(page);
    await expect(panel.getByTestId("session-profile-section-effort")).toBeVisible({ timeout: 10_000 });
    await expect(panel.getByTestId("session-profile-section-fast")).toHaveCount(0);
    await expect(page.getByTestId("session-profile-fast")).toHaveCount(0);
    await page.keyboard.press("Escape");
    // E gli altri controlli della riga restano al loro posto.
    await expect(page.getByTestId("chat-input-context-ring")).toBeVisible();
  });

  test("FAST-MODE-05: quando si può, lo switch Fast dice quanto costa", async ({ page }) => {
    test.info().annotations.push({ type: "spec", description: "FAST-MODE-05" });
    // 2× = 10$/50$ della fast mode contro i 5$/25$ di Opus standard, listino
    // che la CLI scrive nei suoi stessi documenti. «Più veloce» da solo non è
    // un'informazione finché non dici quanto costa.
    await dichiaraFastMode(page, FAST_SERVIBILE);

    await goToApp(page);
    await page.keyboard.press("Escape");
    await openTopic(page, new RegExp(topicName));
    await page.getByRole("textbox", { name: /Campo del messaggio/ }).waitFor({ state: "visible", timeout: 15_000 });

    // The cost is in the switch's text («costa 2×») and, once Fast is on, next
    // to the lightning on the pill. The old 32px button with its own badge is gone.
    const fastSwitch = await openFastSwitch(page);
    await expect(fastSwitch).toBeEnabled();
    await expect(fastSwitch).toContainText(/(costa|costs) 2×/);
    // Earlier serial tests may leave Fast on for this topic: start from off.
    if ((await fastSwitch.getAttribute("aria-checked")) === "true") await fastSwitch.click();
    await expect(fastSwitch).toHaveAttribute("aria-checked", "false");
    await fastSwitch.click();
    await expect(fastSwitch).toHaveAttribute("aria-checked", "true");
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("session-profile-pill-fast")).toContainText("2×");
    // Leave the topic as it was for the next serial test.
    await (await openFastSwitch(page)).click();
    await page.keyboard.press("Escape");
  });
});
