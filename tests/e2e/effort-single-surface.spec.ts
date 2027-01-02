/**
 * @covers EFFORTUI-01
 */
import { expect, test } from "@playwright/test";
import { goToApp, openTopic } from "./helpers";
import { createTopic, deleteTopic, patchTopic, resetPaneStore } from "./helpers/api-fixtures";
import { hermetic } from "./fixtures/hermetic";
import { unfoldProfile } from "./helpers/profile-panel";
import { clickModel, modelDoor } from "./helpers/chat-work";
import IT from "../../client/src/lib/i18n-live-it";

hermetic(test);

/**
 * PIANO §1b.1: l'effort si cambia in UN posto solo, la sezione effort del
 * pannello del profilo di sessione (card 2e4d42e3: lo slider è diventato una
 * fila di pulsanti, uno per tier).
 *
 * 1b.1: viveva in due superfici — il popover del modello e il
 *       SessionConfigPopover — con due grafiche e due idee di "default".
 *       Nel picker del modello adesso non resta NIENTE dell'effort: né il badge
 *       del valore in forza, né il tier che il provider forza sulle sue
 *       sessioni. Quel bottone apre la lista dei modelli e parla di modelli.
 * 1b.2: cinque pill non dicono che `max` viene dopo `xhigh`. La scala è
 *       ordinata: si guida con uno slider.
 */
test.describe.serial("Effort, una sola superficie nel profilo di sessione", () => {
  let topicId: string;
  let topicName: string;

  test.beforeAll(async ({ request }) => {
    topicName = "Effort UI " + Date.now();
    const t = await createTopic(request, topicName);
    topicId = t.id;
  });

  test.afterAll(async ({ request }) => {
    if (topicId) await deleteTopic(request, topicId);
  });

  test.beforeEach(async ({ request }) => {
    // Anche provider/model: il file è `serial`, e il test sul badge 1M lascia una
    // scelta di modello sulla topic. Ripulire in coda al test non basta — se
    // quello fallisce a metà, l'avanzo avvelenerebbe i successivi.
    await patchTopic(request, topicId, { effort: null, provider: null, model: null });
    await resetPaneStore(request, [topicId]);
  });

  test("l'effort vive nella sua sezione, non nella lista dei modelli", async ({ page }) => {
    test.info().annotations.push({ type: "spec", description: "EFFORTUI-01" });
    await goToApp(page);
    await page.keyboard.press("Escape");
    await openTopic(page, new RegExp(topicName));

    const picker = page.getByTestId("session-profile-pill");
    await modelDoor(page).waitFor({ state: "visible", timeout: 10_000 });
    await clickModel(page);
    // The session profile panel (card 2e4d42e3) holds the model list AND the
    // effort, in two separate sections: the effort must not leak into the list.
    const popover = page.getByTestId("session-profile-panel");
    await popover.waitFor({ state: "visible", timeout: 5_000 });
    const models = popover.getByTestId("session-profile-section-model");

    const assertNoEffortInList = async () => {
      for (const tier of ["low", "medium", "high", "xhigh", "max"]) {
        await expect(models.getByTestId(`effort-opt-${tier}`)).toHaveCount(0);
        await expect(models.getByTestId(`session-profile-effort-${tier}`)).toHaveCount(0);
      }
      await expect(page.getByTestId("effort-tier-badge")).toHaveCount(0);
      for (const prov of ["claude-code", "claude", "codex", "openai"]) {
        await expect(popover.getByTestId(`effort-tier-${prov}`)).toHaveCount(0);
      }
    };

    await expect(popover.getByTestId("model-selector-panel")).toBeVisible();
    await assertNoEffortInList();
    for (const older of await popover.getByTestId("model-section-older").all()) await older.click();
    await assertNoEffortInList();
    // One effort control, in its own section.
    await unfoldProfile(page);
    const effort = popover.getByTestId("session-profile-section-effort");
    await expect(effort).toBeVisible();
    for (const tier of ["low", "medium", "high", "xhigh", "max"]) {
      await expect(effort.getByTestId(`session-profile-effort-${tier}`)).toHaveCount(1);
    }
  });

  test("un pulsante effort nel pannello scrive l'override sulla topic", async ({ page, request }) => {
    test.info().annotations.push({ type: "spec", description: "EFFORTUI-01" });
    await goToApp(page);
    await page.keyboard.press("Escape");
    await openTopic(page, new RegExp(topicName));

    await clickModel(page);
    const panel = page.getByTestId("session-profile-panel");
    await panel.waitFor({ state: "visible", timeout: 5_000 });

    // `low` is a non-default tier in this environment unless the provider
    // defaults to low; then pick `max` instead, so the click is an override.
    await unfoldProfile(page);
    const low = panel.getByTestId("session-profile-effort-low");
    const target = (await low.getAttribute("data-default")) === "true" ? "max" : "low";
    const button = panel.getByTestId(`session-profile-effort-${target}`);
    await button.click();
    await expect(button).toHaveAttribute("aria-pressed", "true");

    // The truth is on the server, not just in the DOM.
    await expect
      .poll(async () => {
        const res = await request.get(`/api/topics`);
        if (!res.ok()) return undefined;
        const data = (await res.json()) as { topics?: Record<string, { effort?: string | null }> };
        return data.topics?.[topicId]?.effort;
      }, { timeout: 10_000 })
      .toBe(target);
  });

  test("l'effort compare sulla pillola solo quando si discosta dal default", async ({ page, request }) => {
    test.info().annotations.push({ type: "spec", description: "EFFORTUI-01" });
    await goToApp(page);
    await page.keyboard.press("Escape");
    await openTopic(page, new RegExp(topicName));

    const pill = page.getByTestId("session-profile-pill");
    await modelDoor(page).waitFor({ state: "visible", timeout: 10_000 });
    const badge = pill.getByTestId("session-profile-pill-effort");
    // Following the default: nothing to say about effort on the pill.
    await expect(badge).toHaveCount(0);
    await expect(pill).not.toHaveAttribute("data-effort", /.+/);

    await clickModel(page);
    const panel = page.getByTestId("session-profile-panel");
    await unfoldProfile(page);
    const low = panel.getByTestId("session-profile-effort-low");
    const target = (await low.getAttribute("data-default")) === "true" ? "max" : "low";
    await panel.getByTestId(`session-profile-effort-${target}`).click();
    await page.keyboard.press("Escape");

    await expect(badge).toHaveText(IT[`effort.${target}`]!, { timeout: 5_000 });
    await expect(pill).toHaveAttribute("data-effort", target);

    // A click on the default tier goes back to following the default (effort null).
    await clickModel(page);
    await unfoldProfile(page);
    await panel.locator('[data-testid^="session-profile-effort-"][data-default="true"]').click();
    await page.keyboard.press("Escape");
    await expect(badge).toHaveCount(0, { timeout: 5_000 });
    await expect
      .poll(async () => {
        const res = await request.get(`/api/topics`);
        const data = (await res.json()) as { topics?: Record<string, { effort?: string | null }> };
        return data.topics?.[topicId]?.effort ?? null;
      }, { timeout: 10_000 })
      .toBeNull();
  });

  test("cambiare effort non sposta il campo né i comandi alla sua destra", async ({ page }) => {
    test.info().annotations.push({ type: "spec", description: "EFFORTUI-01" });
    // The pill stands at the right end of the field and grows leftwards with its
    // badge, into the room for the words. What must not move is all the rest: the
    // field, the «+», the microphone, Send and the pill's own right edge.
    await goToApp(page);
    await page.keyboard.press("Escape");
    await openTopic(page, new RegExp(topicName));

    const pill = page.getByTestId("session-profile-pill");
    await modelDoor(page).waitFor({ state: "visible", timeout: 10_000 });
    const card = page.getByTestId("composer-card");
    const geometry = () => card.evaluate((el) => {
      const box = (n: Element) => { const r = n.getBoundingClientRect(); return [r.x, r.y, r.width, r.height].map((v) => Math.round(v * 10) / 10); };
      const pill = el.querySelector('[data-testid="session-profile-pill"]');
      const others = [...el.querySelectorAll("button")].filter((b) => b !== pill && b.getClientRects().length > 0);
      return { card: box(el), others: others.map((b) => [b.dataset.testid ?? b.getAttribute("aria-label"), ...box(b)]) };
    });
    const before = await geometry();
    expect(before.others.length, "the «+», the microphone and Send at least").toBeGreaterThanOrEqual(3);
    let right: number | null = null;

    for (const tier of ["low", "medium"]) {
      await clickModel(page);
      const panel = page.getByTestId("session-profile-panel");
      await unfoldProfile(page);
      const button = panel.getByTestId(`session-profile-effort-${tier}`);
      if ((await button.getAttribute("data-default")) === "true") { await page.keyboard.press("Escape"); continue; }
      await button.click();
      await page.keyboard.press("Escape");
      await expect(pill.getByTestId("session-profile-pill-effort")).toHaveText(IT[`effort.${tier}`]!, { timeout: 5_000 });
      expect(await geometry()).toEqual(before);
      const box = (await pill.boundingBox())!;
      right ??= box.x + box.width;
      expect(box.x + box.width).toBeCloseTo(right, 1);
    }
  });

  test("la finestra del modello si legge in un badge, non in un suffisso tagliato", async ({ page, request }) => {
    test.info().annotations.push({ type: "spec", description: "EFFORTUI-01" });
    // `claude-opus-5[1m]` finiva dentro uno span `truncate` accanto al nome: su
    // una pane stretta veniva tagliato via proprio il suffisso, cioè l'unica cosa
    // che distingue 200k da 1M. Ora la modalità è un badge a sé.
    await patchTopic(request, topicId, { provider: "claude-code", model: "claude-opus-5[1m]" });
    await goToApp(page);
    await page.keyboard.press("Escape");
    await openTopic(page, new RegExp(topicName));

    const picker = page.getByTestId("session-profile-pill");
    await modelDoor(page).waitFor({ state: "visible", timeout: 10_000 });
    // L'identità resta l'id ESATTO della CLI, suffisso compreso: è quello che
    // viene mandato al provider, e non deve essere ricostruito dall'etichetta.
    await expect(picker).toHaveAttribute("data-model", "claude-opus-5[1m]", { timeout: 10_000 });
    // …e il nome non porta più le parentesi. La finestra esce dal trigger chiuso
    // (revisione del selettore 04/10, §3.8: «label · chi esegue»): la si legge
    // nel distintivo 1M della riga aperta.
    await expect(picker).not.toContainText("[1m]");
    await expect(picker.getByTestId("model-context-badge")).toHaveCount(0);
    await clickModel(page);
    // The chosen row says 1M: its 1M switch on, or (a saved id no engine lists
    // here, e.g. a CI runner without `claude`) its window column.
    const chosen = page.getByTestId("session-profile-panel").locator('[data-testid="model-row-wrap"]').filter({ has: page.locator('[aria-pressed="true"]') }).first();
    await expect(chosen).toContainText("1M");
    await page.keyboard.press("Escape");
  });

  test("la finestra c'è per OGNI modello, non solo per quelli a 1M", async ({ page, request }) => {
    test.info().annotations.push({ type: "spec", description: "EFFORTUI-01" });
    // Il difetto segnalato: «il conteggio del contesto non c'è per tutti». Il
    // badge compariva solo sulle varianti col suffisso `[1m]`, quindi la sua
    // assenza non distingueva «questo modello non ha la finestra lunga» da «di
    // questo modello non lo diciamo»: due informazioni opposte, stesso schermo.
    await patchTopic(request, topicId, { provider: "claude-code", model: "claude-haiku-4-5" });
    await goToApp(page);
    await page.keyboard.press("Escape");
    await openTopic(page, new RegExp(topicName));

    const picker = page.getByTestId("session-profile-pill");
    await modelDoor(page).waitFor({ state: "visible", timeout: 10_000 });
    await expect(picker).toHaveAttribute("data-model", "claude-haiku-4-5", { timeout: 10_000 });

    // E nella lista: ogni riga porta il suo numero, così la finestra si vede
    // NEL momento in cui si sceglie e non dopo, sul bottone.
    await clickModel(page);
    const popover = page.getByTestId("session-profile-panel");
    await popover.waitFor({ state: "visible", timeout: 5_000 });
    // The topic carries an explicit claude-code choice; the one selector shows
    // every row of that engine in its company section (MSEL-02), the saved one
    // included even when it is unavailable.
    const models = popover.getByTestId("model-selector-sections");
    await expect(models).toBeVisible();
    const rows = models.locator('[data-testid="model-row"][data-provider="claude-code"]');
    // The list is never empty here, even on a CI runner with no `claude`
    // binary: the saved `claude-haiku-4-5` stays as a disabled "unavailable"
    // row (MP-TASK-06), and that row must state its window like every other.
    await expect(rows.first()).toBeVisible();
    const total = await rows.count();
    const rightEdges: number[] = [];
    for (let i = 0; i < total; i++) {
      const row = rows.nth(i);
      const model = await row.getAttribute("data-model");
      const win = row.getByTestId(`model-window-${model}`);
      // Una finestra si mostra solo se è NOTA (revisione 04/10, AC-12): mai «≈».
      await expect(win, `il modello ${model} deve dire la sua finestra`).toHaveText(
        /^\d+(\.\d)?[KM]$/,
      );
      const box = await win.boundingBox();
      const rowBox = await row.boundingBox();
      if (!box || !rowBox) throw new Error(`riga ${model} non misurabile`);
      rightEdges.push(box.x + box.width);
      // Il numero sta DENTRO la riga: un id lungo deve cedere lui la larghezza
      // (truncate), non spingere la finestra fuori dal popover.
      expect(box.x + box.width, `la finestra di ${model} esce dalla riga`)
        .toBeLessThanOrEqual(rowBox.x + rowBox.width + 0.5);
    }
    // …e una COLONNA, non numeri sparsi: stesso bordo destro per tutti. È la
    // differenza fra una lista che si legge in verticale e tre etichette messe
    // dove capita dopo nomi di lunghezza diversa.
    const min = Math.min(...rightEdges);
    const max = Math.max(...rightEdges);
    expect(max - min, "le finestre devono formare una colonna allineata").toBeLessThanOrEqual(1);
  });
});
