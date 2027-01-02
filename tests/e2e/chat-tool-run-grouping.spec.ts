/**
 * UNA CORSA DI TOOL È UNA RIGA SOLA — nel transcript com'è fatto DAVVERO.
 *
 * Il raggruppamento (`toolGrouping`) era cablato e provato, e non scattava mai:
 * lavora dentro UN messaggio, mentre Claude Code emette un messaggio assistant
 * per ogni blocco. Misurato sul DB vivo: 85 messaggi su 117 sono «una tool
 * call, testo vuoto». Il raggruppatore riceveva sempre un array di lunghezza
 * uno, i test unitari restavano verdi, e a schermo si vedevano N righe sciolte
 * ognuna col vestito completo di un messaggio.
 *
 * Questa spec semina esattamente quella forma — un messaggio per azione, senza
 * prosa — e pretende UNA riga di gruppo. È il caso che i test puri non possono
 * vedere, perché il difetto non era nella funzione: era in ciò che le arrivava.
 *
 * @covers CHAT-TOOL-02
 */
import { test, expect, type Locator, type Page } from "@playwright/test";
import { goToApp, openTopic } from "./helpers";
import { isEvidenceRun } from "./helpers/evidence";
import { createTopic, deleteTopic, resetPaneStore } from "./helpers/api-fixtures";
import { seedMessage } from "./helpers/seed-messages";
import { installSlowTurnCli } from "./helpers/fake-claude-cli";
import { hermetic } from "./fixtures/hermetic";

hermetic(test);

test.describe("Corse di tool nel transcript", () => {
  let topicId: string;
  let topicName: string;
  let sessionKey: string;

  test.beforeAll(async ({ request }) => {
    topicName = `tool-run-${Date.now()}`;
    const topic = await createTopic(request, topicName);
    topicId = topic.id;
    // Stessa derivazione delle altre spec che seminano messaggi.
    sessionKey = `topic:${topic.id.slice(0, 8)}`;

    await seedMessage(request, { sessionKey, role: "user", content: "sistema il modulo" });
    // SEI azioni, SEI messaggi, nessuna prosa: la forma che l'importer produce.
    const azioni = [
      { name: "Read", args: { path: "/src/a.ts" } },
      { name: "Read", args: { path: "/src/b.ts" } },
      { name: "Edit", args: { path: "/src/a.ts" } },
      { name: "Bash", args: { command: "bun test" } },
      { name: "Read", args: { path: "/src/c.ts" } },
      { name: "Edit", args: { path: "/src/b.ts" } },
    ];
    for (const [i, a] of azioni.entries()) {
      await seedMessage(request, {
        sessionKey,
        role: "assistant",
        content: "",
        toolCalls: [{ id: `run-${i}`, name: a.name, args: a.args, status: "success", result: "ok" }],
      });
    }
    await seedMessage(request, { sessionKey, role: "assistant", content: "Fatto." });
  });

  test.afterAll(async ({ request }) => {
    if (topicId) await deleteTopic(request, topicId);
  });

  test.beforeEach(async ({ request }) => {
    await resetPaneStore(request, [topicId]);
  });

  test("sei azioni in sei messaggi collassano in UNA riga di gruppo", async ({ page }) => {
    test.info().annotations.push({ type: "spec", description: "CHAT-TOOL-02" });
    await goToApp(page);
    await openTopic(page, new RegExp(topicName));

    const gruppo = page.locator('[data-testid="tool-group-row"]');
    await expect(gruppo, "la corsa deve produrre una riga di gruppo").toHaveCount(1, { timeout: 15_000 });
    await expect(gruppo.locator('[data-testid="tool-group-summary"]')).toContainText("6 azioni");
    // I conteggi per tool: è la sintesi che rende la riga leggibile.
    await expect(gruppo.locator('[data-testid="tool-group-summary"]')).toContainText("Lettura ×3");

    // Chiusa, le righe per-azione NON sono a schermo: è tutto il punto.
    await expect(page.locator('[data-testid="tool-call-row-run-0"]')).toHaveCount(0);

    // …e aprendola ci sono tutte e sei.
    await gruppo.locator('[data-testid="tool-group-summary"]').click({ position: { x: 12, y: 8 } });
    for (let i = 0; i < 6; i++) {
      await expect(page.locator(`[data-testid="tool-call-row-run-${i}"]`)).toBeVisible();
    }
  });

  test("la corsa è UN item: sei azioni non portano sei bolle di messaggio", async ({ page }) => {
    test.info().annotations.push({ type: "spec", description: "CHAT-TOOL-02" });
    // Il vuoto fra le righe non veniva dai margini della riga di tool: veniva
    // dal fatto che ogni azione era un MESSAGGIO, e ogni messaggio si porta
    // dietro bolla, margini e la riga dell'orario. Fusa la corsa, il vestito si
    // paga una volta.
    await goToApp(page);
    await openTopic(page, new RegExp(topicName));

    const scroller = page.locator(`[aria-label="Messages for ${topicName}"]`);
    await expect(scroller).toBeVisible({ timeout: 15_000 });
    await expect(page.locator('[data-testid="tool-group-row"]')).toHaveCount(1, { timeout: 15_000 });

    // utente + corsa (una sola) + risposta finale = 3 bolle, non 8.
    const bolle = page.locator(`[aria-label="Messages for ${topicName}"] [data-testid="chat-message"]`);
    await expect(bolle).toHaveCount(3);
  });
});

/**
 * IL ROSSO È PER LA CORSA PERSA, NON PER L'INCIDENTE.
 *
 * Il titolo «N azioni» virava al rosso appena UNA azione falliva: una Read
 * andata male su cinque tingeva la corsa intera, e la riga gridava disastro
 * dove quattro azioni su cinque erano riuscite. Il conto dei fallimenti stava
 * già accanto, sul badge, con il numero. Ora il titolo resta neutro e conta; il
 * rosso pieno arriva solo quando non se n'è salvata nemmeno una.
 *
 * Il rosso non si scrive a mano qui dentro: si LEGGE dal badge «✗ N fallite»
 * del gruppo stesso, che è rosso per costruzione. Così la guardia confronta due
 * colori calcolati dallo stesso schermo, non sopravvive a un cambio di palette
 * per finta, e non può passare perché ha indovinato una costante.
 */
const colorOf = (loc: Locator) => loc.evaluate((el) => getComputedStyle(el).color);

test.describe("Il colore di una corsa di tool", () => {
  let topicId: string;
  let topicName: string;
  let sessionKey: string;

  test.beforeAll(async ({ request }) => {
    topicName = `tool-red-${Date.now()}`;
    const topic = await createTopic(request, topicName);
    topicId = topic.id;
    sessionKey = `topic:${topic.id.slice(0, 8)}`;

    // Una corsa = N messaggi assistant con UNA azione ciascuno, che è la forma
    // che l'importer produce davvero (vedi il commento in cima al file).
    const corsa = async (prefisso: string, esiti: Array<"success" | "error">) => {
      for (const [i, status] of esiti.entries()) {
        await seedMessage(request, {
          sessionKey,
          role: "assistant",
          content: "",
          toolCalls: [
            {
              id: `${prefisso}-${i}`,
              name: "Read",
              args: { path: `/src/${prefisso}-${i}.ts` },
              status,
              ...(status === "error" ? { error: "ENOENT" } : { result: "ok" }),
            },
          ],
        });
      }
    };

    await seedMessage(request, { sessionKey, role: "user", content: "sistema il modulo" });
    // Tre corse, separate da prosa: la prosa spezza la corsa, quindi ogni
    // gruppo è suo e i tre colori stanno sullo stesso schermo, confrontabili.
    await corsa("pulita", ["success", "success", "success"]);
    await seedMessage(request, { sessionKey, role: "assistant", content: "Ora tocco i file." });
    await corsa("parziale", ["success", "error", "success", "success", "success"]);
    await seedMessage(request, { sessionKey, role: "assistant", content: "Riprovo altrove." });
    await corsa("persa", ["error", "error", "error"]);
  });

  test.afterAll(async ({ request }) => {
    if (topicId) await deleteTopic(request, topicId);
  });

  test.beforeEach(async ({ request }) => {
    await resetPaneStore(request, [topicId]);
  });

  test("una fallita su cinque lascia il titolo neutro, tre su tre lo fanno rosso", async ({ page }) => {
    test.info().annotations.push({ type: "spec", description: "CHAT-TOOL-02" });
    await goToApp(page);
    await openTopic(page, new RegExp(topicName));

    const gruppi = page.locator('[data-testid="tool-group-row"]');
    await expect(gruppi, "tre corse separate da prosa = tre righe di gruppo").toHaveCount(3, { timeout: 15_000 });
    const [pulita, parziale, persa] = [gruppi.nth(0), gruppi.nth(1), gruppi.nth(2)];

    // La corsa riuscita: nessun badge, e il suo titolo è il NEUTRO di
    // riferimento con cui si misurano gli altri due.
    await expect(pulita.getByTestId("tool-group-title")).toHaveText("3 azioni");
    await expect(pulita.getByTestId("tool-group-errors")).toHaveCount(0);
    const neutro = await colorOf(pulita.getByTestId("tool-group-title"));

    // 1 su 5: il fallimento si vede, e si vede DOVE va detto. Il badge lo conta,
    // il titolo continua a contare le azioni e non cambia colore.
    await expect(parziale.getByTestId("tool-group-title")).toHaveText("5 azioni");
    await expect(parziale.getByTestId("tool-group-errors")).toContainText("1 fallita");
    const rossoParziale = await colorOf(parziale.getByTestId("tool-group-errors"));
    const partialTitle = await colorOf(parziale.getByTestId("tool-group-title"));
    expect(partialTitle, "una fallita su cinque non è una corsa fallita").not.toBe(rossoParziale);
    expect(partialTitle, "resta esattamente il neutro della corsa riuscita").toBe(neutro);

    // 3 su 3: qui il rosso è dovuto, ed è ESATTAMENTE quello del suo badge.
    await expect(persa.getByTestId("tool-group-title")).toHaveText("3 azioni");
    await expect(persa.getByTestId("tool-group-errors")).toContainText("3 fallite");
    const rossoPersa = await colorOf(persa.getByTestId("tool-group-errors"));
    const lostTitle = await colorOf(persa.getByTestId("tool-group-title"));
    expect(lostTitle, "nessuna azione salvata: la corsa intera è rossa").toBe(rossoPersa);
    expect(lostTitle, "e non è più il neutro").not.toBe(neutro);

    if (isEvidenceRun()) await scattoDiConsegna(page, gruppi);
  });

  test("the failure badge opens the closed group ON the failed row", async ({ page }) => {
    test.info().annotations.push({ type: "spec", description: "CHAT-TOOL-02" });
    await goToApp(page);
    await openTopic(page, new RegExp(topicName));

    const partialRun = page.locator('[data-testid="tool-group-row"]').nth(1);
    await expect(partialRun).toBeVisible({ timeout: 15_000 });
    const badge = partialRun.getByTestId("tool-group-errors");
    // The badge names the error before anyone clicks: its title is the first
    // line of the first failure.
    await expect(badge).toHaveAttribute("title", "ENOENT");
    // Closed group: the per-call rows do not exist yet.
    await expect(page.getByTestId("tool-call-row-parziale-1")).toHaveCount(0);

    await badge.click();
    const failedRow = page.getByTestId("tool-call-row-parziale-1");
    await expect(failedRow).toBeVisible();
    await expect(failedRow).toHaveAttribute("data-highlighted", "true");
    await expect(failedRow).toBeInViewport();
    // The row opened by itself: the error is readable without a second click.
    await expect(failedRow.getByTestId("tool-call-error")).toContainText("ENOENT");
    // The rest of the group is open too, and the ring fades by itself.
    await expect(page.getByTestId("tool-call-row-parziale-0")).toBeVisible();
    await expect(failedRow).not.toHaveAttribute("data-highlighted", "true", { timeout: 5_000 });
  });
});

/**
 * L'anteprima del task: le tre corse a confronto in un ritaglio MISURATO.
 *
 * Il rettangolo si legge dalle righe vere invece di indovinarlo, e la larghezza
 * si allarga finché il rapporto altezza/larghezza sta sotto 0.70: sopra quella
 * soglia la card dell'anteprima taglia il fondo invece di rimpicciolire, e
 * l'ultima corsa (quella rossa, cioè il punto) sparirebbe dal ritaglio.
 */
async function scattoDiConsegna(page: Page, gruppi: Locator): Promise<void> {
  const prima = await gruppi.first().boundingBox();
  const ultima = await gruppi.last().boundingBox();
  if (!prima || !ultima) return;
  const margine = 10;
  const viewport = page.viewportSize() ?? { width: 1280, height: 800 };
  const x = Math.max(0, prima.x - margine);
  const y = Math.max(0, prima.y - margine);
  const height = Math.ceil(ultima.y + ultima.height + margine - y);
  // Stretto: a 268px di larghezza la scala la decide la LARGHEZZA del ritaglio,
  // e ogni pixel di bianco a destra rimpicciolisce le tre righe per niente. 340
  // tiene dentro tutto l'inchiostro (icona, titolo, badge, conteggi) e lascia
  // fuori la colonna dei numeri, che qui è vuota.
  const width = Math.min(viewport.width - x, Math.ceil(Math.max(340, height / 0.68)));
  await page.screenshot({
    path: "test-results/tool-group-colore.png",
    clip: { x, y, width, height },
  });
}

/**
 * A LIVE RUN OPENS ONCE AND CLOSES ONCE.
 *
 * Reported 02/01: "the chat closes and opens some folds while it streams". The
 * group was open only while a call was running, so in the seconds the model
 * thinks between two calls it folded away, and unfolded at the next one.
 */
test.describe("A live run of tools", () => {
  test("stays open between its calls and folds once, when the answer arrives", async ({ page, request }) => {
    test.info().annotations.push({ type: "spec", description: "CHAT-TOOL-02" });
    const removeCli = installSlowTurnCli();
    const topic = await createTopic(request, `tool-live-${Date.now()}`);
    try {
      await resetPaneStore(request, [topic.id]);
      await goToApp(page);
      await openTopic(page, new RegExp(topic.name));
      // Every change of the group's fold, as the page makes it.
      await page.evaluate(() => {
        const seen: string[] = [];
        (window as unknown as { __folds: string[] }).__folds = seen;
        const read = () => {
          const now = document.querySelector('[data-testid="tool-group-toggle"]')?.getAttribute("aria-expanded");
          if (now && now !== seen[seen.length - 1]) seen.push(now);
        };
        new MutationObserver(read).observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ["aria-expanded"] });
      });
      const field = page.locator('[data-testid="chat-input-area"]:visible [data-testid="chat-message-input"]').first();
      await field.fill("TOOLRUN:5:1200:900");
      await field.press("Enter");
      if (isEvidenceRun()) {
        await expect(page.getByTestId("tool-group-summary")).toContainText("4 azioni", { timeout: 30_000 });
        await page.screenshot({ path: "test-results/daily-annoyances/folds-between-calls.png" });
      }
      await expect(page.locator('[data-testid="chat-message"]').filter({ hasText: "END of the run." })).toBeVisible({ timeout: 40_000 });
      await expect(page.getByTestId("tool-group-toggle")).toHaveAttribute("aria-expanded", "false");
      expect(await page.evaluate(() => (window as unknown as { __folds: string[] }).__folds)).toEqual(["true", "false"]);
    } finally {
      removeCli();
      await deleteTopic(request, topic.id).catch(() => {});
    }
  });

  test("closed by a click it stays closed while the run goes on", async ({ page, request }) => {
    test.info().annotations.push({ type: "spec", description: "CHAT-TOOL-02" });
    const removeCli = installSlowTurnCli();
    const topic = await createTopic(request, `tool-click-${Date.now()}`);
    try {
      await resetPaneStore(request, [topic.id]);
      await goToApp(page);
      await openTopic(page, new RegExp(topic.name));
      const field = page.locator('[data-testid="chat-input-area"]:visible [data-testid="chat-message-input"]').first();
      await field.fill("TOOLRUN:6:1200:900");
      await field.press("Enter");
      const fold = page.getByTestId("tool-group-toggle");
      await expect(fold).toHaveAttribute("aria-expanded", "true", { timeout: 30_000 });
      await page.getByTestId("tool-group-summary").click();
      await expect(fold).toHaveAttribute("aria-expanded", "false");
      // Two calls later it still is, with nothing under it.
      await expect(page.getByTestId("tool-group-summary")).toContainText("/5 azioni", { timeout: 30_000 });
      await expect(fold).toHaveAttribute("aria-expanded", "false");
      // And the next click shows all of them, not the running one alone.
      await page.getByTestId("tool-group-summary").click();
      await expect(page.locator('[data-testid="tool-group-row"] [data-testid^="tool-call-row-"]')).not.toHaveCount(1);
      await expect(fold).toHaveAttribute("aria-expanded", "true");
    } finally {
      removeCli();
      await deleteTopic(request, topic.id).catch(() => {});
    }
  });

  test("a long command says it works from its first second, opens at five and folds with its turn", async ({ page, request }) => {
    test.info().annotations.push({ type: "spec", description: "CHAT-TOOL-03" });
    const removeCli = installSlowTurnCli();
    const topic = await createTopic(request, `tool-long-${Date.now()}`);
    try {
      await resetPaneStore(request, [topic.id]);
      await goToApp(page);
      await openTopic(page, new RegExp(topic.name));
      // Every change of the row's fold: when, and the seconds the row was saying.
      await page.evaluate(() => {
        const seen: { open: string; at: number; says: number }[] = [];
        (window as unknown as { __folds: typeof seen }).__folds = seen;
        const read = () => {
          const now = document.querySelector('[data-testid^="tool-call-row-"] button')?.getAttribute("aria-expanded");
          if (!now || now === seen[seen.length - 1]?.open) return;
          const says = Number.parseInt(document.querySelector('[data-testid^="tool-call-row-"] [data-testid="tool-elapsed"]')?.textContent ?? "", 10);
          seen.push({ open: now, at: performance.now() / 1000, says });
        };
        new MutationObserver(read).observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ["aria-expanded"] });
      });
      const field = page.locator('[data-testid="chat-input-area"]:visible [data-testid="chat-message-input"]').first();
      await field.fill("TOOLRUN:1:4000:7000");
      await field.press("Enter");
      const row = page.locator('[data-testid^="tool-call-row-"]').first();
      const head = row.getByRole("button").first();
      // Closed, it says what it does and for how long, with nothing written yet.
      await expect(row.getByTestId("tool-elapsed")).toHaveText(/^1\s?s$/, { timeout: 30_000 });
      await expect(head).toHaveAttribute("aria-expanded", "false");
      await expect(row.getByTestId("tool-call-name")).not.toBeEmpty();
      await expect(head).toContainText("echo step 1");
      if (isEvidenceRun()) await page.screenshot({ path: "test-results/daily-annoyances/long-command-1s.png" });
      await expect(head).toHaveAttribute("aria-expanded", "true", { timeout: 15_000 });
      // The command is over, the turn is not: it stays open.
      await expect(row).toHaveAttribute("data-status", "success", { timeout: 15_000 });
      await expect(head).toHaveAttribute("aria-expanded", "true");
      if (isEvidenceRun()) await page.screenshot({ path: "test-results/daily-annoyances/long-command-over.png" });
      await expect(page.locator('[data-testid="chat-message"]').filter({ hasText: "END of the run." })).toBeVisible({ timeout: 30_000 });
      await expect.poll(() => page.evaluate(() => (window as unknown as { __folds: { open: string }[] }).__folds.map((f) => f.open))).toEqual(["false", "true", "false"]);
      const [, opened, closed] = await page.evaluate(() => (window as unknown as { __folds: { at: number; says: number }[] }).__folds);
      // The delay counts from the start of the command, which the row's clock reads too: the row may be drawn a second late.
      expect(opened!.says, "not before five seconds").toBeGreaterThanOrEqual(4);
      expect(closed!.at - opened!.at, "not as the command ends: with the turn").toBeGreaterThan(4);
    } finally {
      removeCli();
      await deleteTopic(request, topic.id).catch(() => {});
    }
  });
});
