/**
 * LA GEOMETRIA DEI WIDGET DENTRO UNA TAB, misurata sull'elemento renderizzato.
 *
 * «Il tasto, cerchietto per chiudere una tab, non è ben posizionato, così come
 * il loader e la notifica. Il numero non è centrato al centro del pallino, né
 * verticalmente, così come il testo della tab non è ben centrato verticalmente»
 * (Attilio, 10/08).
 *
 * Erano quattro difetti con DUE cause, e nessuna delle due si vede da un test
 * unitario perché le costanti erano coerenti fra loro:
 *
 *  1. IL BINARIO ALLINEAVA LA SCATOLA, NON IL GLIFO. `.row-actions` si fermava a
 *     `ROW_PX` (8px) dal bordo interno — ma con la scatola, che è 28 attorno a un
 *     glifo da 16. Il cerchietto disegnato finiva quindi a 14px dal bordo, mentre
 *     il badge che sostituisce ne sta 8: passando il mouse, il pallino spariva e
 *     il cerchio compariva SEI PIXEL più a sinistra.
 *  2. RIGHE DI TESTO ALTE UN NUMERO DISPARI DI MEZZI PIXEL. L'etichetta ereditava
 *     l'interlinea del body (1,5 × 13 = 19,5) dentro una tab da 28: nasceva a
 *     4,25px. Il badge aveva `leading-none` (11) in una pastiglia da 16: 2,5px.
 *     Una riga di testo che nasce su un quarto o un mezzo pixel si rasterizza
 *     spalmata su due righe di sub-pixel — si legge «non centrata», ed è
 *     letteralmente vero.
 *
 * Quindi si misura QUI: dove cadono i rettangoli, e dove cade l'INCHIOSTRO dei
 * glifi (non la loro scatola — la scatola era già centrata, ed è il motivo per
 * cui il difetto era invisibile a chi guardava solo i `getBoundingClientRect`).
 */
import { test, expect, type Page } from "@playwright/test";
import { goToApp, openTopic } from "./helpers";
import { createTopic, deleteTopic, resetPaneStore } from "./helpers/api-fixtures";
import { attentionUpdated, stageAttention } from "./helpers/attention";
import { interceptWebSocket } from "./helpers/ws-helpers";
import { hermetic } from "./fixtures/hermetic";

hermetic(test);

/** `ROW_PX` risolto in pixel (`ROW_ACTIONS_INSET_PX` in `lib/selectionStyles.ts`):
 *  il bordo interno del contenuto di una riga. È dove si fermano i segnali
 *  quieti in coda, e quindi dove deve fermarsi anche il comando che li copre. */
const ROW_PX = 8;
/** Il glifo dentro il comando (`ROW_ACTION_GLYPH`). */
const GLIFO = 16;

const TS = Date.now();
let a: { id: string; name: string };
let b: { id: string; name: string };
let sessionKeyA = "";

test.beforeAll(async ({ request }) => {
  a = await createTopic(request, `GeoTab-A-${TS}`);
  b = await createTopic(request, `GeoTab-B-${TS}`);
  // Il sessionKey lo assegna il server: leggerlo invece di ricostruirlo fa sì
  // che un cambio di convenzione rompa il test in modo evidente, invece di
  // fargli iniettare frame che nessuno raccoglie (verde vuoto).
  const res = await request.get(`/api/topics`, { ignoreHTTPSErrors: true });
  const body = await res.json();
  sessionKeyA = (body.topics ?? {})[a.id]?.sessionKey ?? "";
  if (!sessionKeyA) throw new Error("la topic non ha sessionKey: senza, il loader non si accende");
});

test.afterAll(async ({ request }) => {
  for (const t of [a, b]) await deleteTopic(request, t.id).catch(() => {});
});

/**
 * Opens two tabs and lights up, on the FIRST (which stays inactive, so it can
 * carry the badge), the notification count, a running turn, or both. The tab
 * has ONE slot (TABSLOT-02): with both on it draws the ring around the number,
 * so the badge and the loader are measured each in the state that draws it.
 */
async function tabCarica(page: Page, { unread = true, stream = true }: { unread?: boolean; stream?: boolean } = {}) {
  const ws = await interceptWebSocket(page);
  await goToApp(page);
  await page.keyboard.press("Escape");
  await openTopic(page, new RegExp(a.name));
  await openTopic(page, new RegExp(b.name));
  const tab = page.locator(`[data-pane-id="${a.id}"]`);
  await expect(tab).toBeVisible({ timeout: 15000 });
  // A finished chat is not working (notifications-redesign: one state per
  // subject), so the number and the ring together are a turn still open that
  // waits for you: `needs-you`, which keeps its number while the turn runs.
  // A permission and not a question: a question adds its own chip to the slot
  // (OPENQ-11, measured by questions-badge.spec.ts).
  if (unread) await stageAttention(ws, attentionUpdated(`topic:${a.id}`, stream ? { state: "needs-you", reason: "permission", unread: 3 } : { state: "finished", unread: 3 }));
  if (stream) ws.send({ type: "stream:start", sessionKey: sessionKeyA, topicId: a.id, messageId: "geo_probe" });
  if (unread) await expect(tab.locator("span").filter({ hasText: /^3$/ })).toBeVisible({ timeout: 8000 });
  if (stream) await expect(tab.locator("[data-loader-state]")).toBeVisible({ timeout: 8000 });
  return tab;
}

interface Misura {
  tab: { w: number; h: number };
  label: Riquadro | null;
  labelInk: Ink | null;
  loader: Riquadro | null;
  loaderGlifo: Riquadro | null;
  badge: Riquadro | null;
  badgeInk: Ink | null;
  slot: Riquadro | null;
  /** The command the slot turns into under the pointer (close, or stop). */
  comando: Riquadro | null;
}
interface Riquadro { w: number; h: number; sx: number; dx: number; dCentro: number }
interface Ink { dCentro: number; inkSx: number; inkDx: number }

async function misura(page: Page, paneId: string): Promise<Misura> {
  return page.evaluate((id) => {
    const r2 = (n: number) => Math.round(n * 100) / 100;
    const tab = document.querySelector(`[data-pane-id="${CSS.escape(id)}"]`) as HTMLElement;
    const rt = tab.getBoundingClientRect();
    const box = (el: Element | null) => {
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return {
        w: r2(r.width), h: r2(r.height),
        sx: r2(r.left - rt.left), dx: r2(rt.right - r.right),
        dCentro: r2(r.top + r.height / 2 - (rt.top + rt.height / 2)),
      };
    };
    // L'INCHIOSTRO di un testo, non la sua scatola: baseline dedotta dal box del
    // testo più le metriche del font, poi centro ottico dei glifi EFFETTIVI.
    // È l'unico modo di vedere il difetto — la scatola era centrata benissimo.
    //
    // La baseline dedotta è esatta, non una stima: verificata contro una sonda
    // inline alta 0 su `vertical-align: baseline` su nove font (SF, Helvetica,
    // Arial, Verdana, Georgia, Courier New, Times, Impact, Menlo) — scarto 0,000
    // in tutti e nove. Vale perché Blink arrotonda ascent/descent agli interi in
    // un posto solo, e canvas e layout leggono quel posto.
    const ink = (el: Element | null) => {
      if (!el) return null;
      const node = Array.from(el.childNodes).find((n) => n.nodeType === 3 && n.textContent?.trim());
      if (!node) return null;
      const range = document.createRange();
      range.selectNodeContents(el);
      const rr = range.getBoundingClientRect();
      const cs = getComputedStyle(el as HTMLElement);
      const ctx = document.createElement("canvas").getContext("2d")!;
      ctx.font = `${cs.fontStyle} ${cs.fontWeight} ${cs.fontSize}/${cs.lineHeight} ${cs.fontFamily}`;
      const mm = ctx.measureText(node.textContent!.trim());
      const baseline = rr.top + mm.fontBoundingBoxAscent;
      const centro = (baseline - mm.actualBoundingBoxAscent + baseline + mm.actualBoundingBoxDescent) / 2;
      const r = el.getBoundingClientRect();
      return {
        dCentro: r2(centro - (r.top + r.height / 2)),
        inkSx: r2(rr.left - mm.actualBoundingBoxLeft - r.left),
        inkDx: r2(r.right - (rr.left + mm.actualBoundingBoxRight)),
      };
    };
    const loader = tab.querySelector("[data-loader-state]");
    // The pill by its attribute, not its colour class: a lit tab paints its
    // fill and the pill takes the on-fill variant, which is not `bg-primary`.
    const badge = tab.querySelector("span[data-notification-count]");
    return {
      tab: { w: r2(rt.width), h: r2(rt.height) },
      label: box(tab.querySelector('[data-testid="pane-tab-label"]')),
      labelInk: ink(tab.querySelector('[data-testid="pane-tab-label"]')),
      loader: box(loader),
      loaderGlifo: box(loader?.querySelector("span") ?? null),
      badge: box(badge),
      badgeInk: ink(badge),
      slot: box(tab.querySelector('[data-testid="pane-tab-slot"]')),
      // The slot holds ONE command at a time (CHROME-12), centred on it.
      comando: box(tab.querySelector(".tab-slot-command > :first-child")),
    };
  }, paneId);
}

test.describe("I widget in coda a una tab", () => {
  for (const state of [{ unread: true, stream: false }, { unread: false, stream: true }]) {
  test(`GEO-1: il cerchio di chiusura atterra ESATTAMENTE sul ${state.unread ? "badge" : "loader"} che sostituisce`, async ({ page, request }) => {
    test.info().annotations.push({ type: "spec", description: "CHROME-04" });
    test.info().annotations.push({ type: "spec", description: "TABSLOT-02" });
    {
      await resetPaneStore(request, [a.id, b.id]);
      const tab = await tabCarica(page, state);
      const riposo = await misura(page, a.id);
      // The command appears only with the pointer over the tab: Close on the
      // idle tab, Stop on the one whose turn runs (CHROME-12), same place.
      await tab.hover();
      await expect(tab.getByTestId(state.stream ? "pane-tab-stop" : "pane-tab-close")).toBeVisible();
      const sopra = await misura(page, a.id);

      // THE SLOT is the tab's last zone, at the same place in every state:
      // that is what keeps the label from moving. It is centred on the
      // command glyph's column, so it reaches (20 - 16) / 2 into the padding.
      expect(riposo.slot!.dx, "lo slot e' centrato sulla colonna del glifo").toBe(ROW_PX - (riposo.slot!.w - GLIFO) / 2);
      expect(sopra.slot, "lo slot non si muove sotto il puntatore").toEqual(riposo.slot);
      // The signal at rest (the badge, or the loader) sits centred in the slot…
      const signal = state.unread ? riposo.badge! : riposo.loader!;
      const slotMid = riposo.slot!.dx + riposo.slot!.w / 2;
      expect(signal.dx + signal.w / 2, "il segnale sta al centro dello slot").toBe(slotMid);
      // …and the command's GLYPH lands on the same centre (CHROME-04), ending
      // at ROW_PX from the edge like the row's (CHROME-05): its box is larger
      // than the glyph, the glyph is what the eye follows.
      const ring = sopra.comando!;
      const glyphDx = ring.dx + (ring.w - GLIFO) / 2;
      expect(glyphDx, "il glifo del comando finisce a ROW_PX dal bordo").toBe(ROW_PX);
      expect(glyphDx + GLIFO / 2, "il glifo del comando atterra dove stava il segnale").toBe(slotMid);
      expect(ring.dCentro, "comando centrato in verticale").toBe(0);
    }
  });
  }

  test("GEO-2: nessuna riga di testo nasce su un frammento di pixel", async ({ page, request }) => {
    await resetPaneStore(request, [a.id, b.id]);
    await tabCarica(page);
    const m = await misura(page, a.id);
    // È la causa: (28 − 19,5) / 2 = 4,25 per l'etichetta, (16 − 11) / 2 = 2,5 per
    // il numero. Con altezze pari dentro contenitori pari il conto è intero e il
    // rasterizzatore ha una griglia su cui posarsi.
    const wholeHalf = (n: number) => Number.isInteger(n * 2);
    expect(wholeHalf((m.tab.h - m.label!.h) / 2), `etichetta alta ${m.label!.h} in una tab da ${m.tab.h}`).toBe(true);
    expect(m.label!.dCentro, "etichetta centrata in verticale").toBe(0);
  });

  test("GEO-3: il numero sta al centro del pallino, sui due assi", async ({ page, request }) => {
    await resetPaneStore(request, [a.id, b.id]);
    // The pill is the slot's signal when nothing is running.
    await tabCarica(page, { stream: false });
    const m = await misura(page, a.id);
    expect(m.badge!.w, "pallino").toBe(16);
    expect(m.badge!.h).toBe(16);
    // Mezzo pixel di tolleranza: sotto quella soglia non c'è niente da vedere
    // nemmeno su uno schermo a densità doppia. Prima erano 0,62px in basso.
    expect(Math.abs(m.badgeInk!.dCentro), "cifra rispetto al centro verticale").toBeLessThan(0.5);
    // L'asse ORIZZONTALE non ha la stessa soglia, e la ragione non è una resa:
    // è che sulle due assi possiamo cose diverse.
    //
    // In verticale l'inchiostro si centra per costruzione, perché `text-box-edge`
    // esiste e taglia la line box sulle cime delle maiuscole. In orizzontale non
    // c'è nessun equivalente: qualunque centratura centra la SCATOLA DI AVANZAMENTO
    // del glifo, e dentro quella scatola l'inchiostro sta dove le due spalle del
    // font lo mettono. Lo scarto che resta vale (spalla sinistra − spalla destra) / 2,
    // ed è una proprietà del font, non nostra: nessuna riga di CSS la toglie.
    //
    // Misurato: 0,00px con SF (macOS), 0,66px con DejaVu Sans, che è quello che il
    // runner Linux risolve. Un pixel copre entrambi e resta sotto la soglia del
    // visibile anche a densità doppia. NON è una tolleranza alzata per far passare
    // il rosso: fino a oggi questa riga su Linux non era MAI stata valutata, perché
    // l'asserzione verticale qui sopra falliva prima e portava via il test.
    expect(Math.abs(m.badgeInk!.inkSx - m.badgeInk!.inkDx), "cifra rispetto al centro orizzontale").toBeLessThan(1);

    // …E ADESSO LA STESSA MISURA CONTRO UN RIFERIMENTO CHE QUESTA STESSA RUN
    // PRODUCE, perché con un font solo il numero qui sopra non dice se a
    // centrare siamo noi o se ci va bene.
    //
    // Storia, per non ripeterla. Questo test è stato verde su macOS e rosso sul
    // runner Linux per tre tentativi identici (−1,00px), e la lettura comoda era
    // «è il rasterizzatore, alza la tolleranza». Non lo era, e non era nemmeno
    // rasterizzazione. Qualunque centratura verticale centra la LINE BOX, e
    // dentro la line box il testo si posa per BASELINE: l'inchiostro di una
    // cifra — che sta tutto sopra la baseline — cade fuori asse di
    //     floor((altezzaPastiglia − ascent − descent)/2) + ascent
    //     − altezzaPastiglia/2 + (inkDescent − inkAscent)/2
    // cioè di un numero che decide il FONT. Stessa identica CSS, Chromium 147,
    // dieci font: da +2,01 (Georgia) a −1,00. Il −1,00 è DejaVu Sans (ascent 10,
    // descent 3, cifra alta 8,16 a 11px), cioè proprio il font che il runner
    // Linux risolve dalla pila UI: caricato via @font-face su questa macchina dà
    // −1,004, che è al centesimo il rosso di CI. Con `cap-box` lo stesso font dà
    // +0,043.
    //
    // Quella formula è calcolabile QUI, dalle metriche del font che la pagina
    // sta usando: è «dove cadrebbe la cifra senza `cap-box`». Verificata contro
    // la misura vera con la trim spenta su otto famiglie: coincide al
    // millesimo. Serve a due cose: dà al controllo un riferimento deterministico
    // invece di una seconda tolleranza a occhio, e dice se il controllo sta
    // controllando qualcosa — con `sans-serif` (Helvetica su macOS, DejaVu su
    // Linux) il riferimento è ostile di quasi un pixel, e se un giorno non lo
    // fosse più questo test lo dice invece di passare a vuoto.
    const supporta = await page.evaluate(() => CSS.supports("text-box-edge", "cap alphabetic"));
    expect(supporta, "il motore del banco deve avere text-box-edge, o `cap-box` non fa nulla").toBe(true);

    /**
     * Il font di riferimento si CERCA, non si nomina.
     *
     * La prima stesura fissava `sans-serif` e pretendeva che fosse ostile. Su
     * macOS lo è (Helvetica, previsione -0,67px) e la guardia funzionava; sul
     * runner Linux la stessa riga ha misurato **0** ed è caduta, perché quale
     * font concreto stia dietro una famiglia generica lo decide la macchina, e
     * una macchina può benissimo risolverla in qualcosa di simmetrico o non
     * averla affatto. Una guardia contro il verde a vuoto che diventa lei stessa
     * un rosso dipendente dalla macchina non ha guadagnato niente: ha spostato
     * il problema.
     *
     * Quindi si prova un elenco e si tiene la PIÙ ostile. La guardia cade solo
     * se NESSUNA famiglia disponibile sposta la cifra, che è il vero caso in cui
     * il controllo qui sotto non controllerebbe niente e va saputo.
     */
    /**
     * Solo famiglie a CIFRE ALLINEATE, e l'esclusione è tecnica, non estetica.
     *
     * `text-box-edge: cap alphabetic` taglia la line box fra l'altezza delle
     * maiuscole e la linea di base, e centra l'inchiostro **a patto che le cifre
     * stiano lì dentro**. Georgia (e le altre con cifre di stile antico) disegna
     * i numeri come minuscole: il 3 e il 9 scendono sotto la linea di base, il 6
     * e l'8 salgono sopra l'altezza delle maiuscole. Con quelle il riferimento
     * misura 1,83px e non è un difetto nostro: è una famiglia che rompe l'assunto
     * che la regola CSS codifica, e nessun prodotto la centra senza cambiare
     * regola. Metterla qui vorrebbe dire pretendere dall'app una cosa che non le
     * si chiede, visto che il suo stack tipografico non la contiene.
     */
    const CANDIDATI = ["sans-serif", "serif", "monospace", "DejaVu Sans", "Liberation Sans", "Arial", "Verdana"];
    const previsione = async (): Promise<number> => page.evaluate((id) => {
      const el = document.querySelector(`[data-pane-id="${CSS.escape(id)}"]`)!
        .querySelector("span[data-notification-count]") as HTMLElement;
      const cs = getComputedStyle(el);
      const ctx = document.createElement("canvas").getContext("2d")!;
      ctx.font = `${cs.fontStyle} ${cs.fontWeight} ${cs.fontSize}/${cs.lineHeight} ${cs.fontFamily}`;
      const mm = ctx.measureText(el.textContent!.trim());
      const h = el.getBoundingClientRect().height;
      const A = mm.fontBoundingBoxAscent, D = mm.fontBoundingBoxDescent;
      return Math.round((Math.floor((h - A - D) / 2) + A - h / 2
        + (mm.actualBoundingBoxDescent - mm.actualBoundingBoxAscent) / 2) * 100) / 100;
    }, a.id);

    // Lo stack VERO dell'app entra in gara per primo, e senza di lui questa
    // guardia non regge sui due sistemi. Su macOS il default è SF e non è ostile
    // (+0,12px), quindi serve una famiglia imposta; sul runner Linux il default
    // È il font ostile — DejaVu Sans, -1,00px, esattamente quello che ha fatto
    // scoprire il difetto — mentre `sans-serif` lì ha misurato 0 e ha fatto
    // cadere la guardia su un fatto che riguardava l'inventario di font della
    // macchina e non il prodotto. Con il default in gara, su ogni macchina esiste
    // almeno un candidato ostile per costruzione.
    let ostile = { famiglia: "", scarto: await previsione() };
    const provati: string[] = [`(stack dell'app)=${ostile.scarto}`];
    for (const famiglia of CANDIDATI) {
      await page.addStyleTag({ content: `[data-notification-count] { font-family: ${famiglia} !important; }` });
      await expect
        .poll(async () => page.evaluate(() => {
          const d = document.querySelector("[data-notification-count]");
          return d ? getComputedStyle(d).fontFamily : "";
        }), { timeout: 5000 })
        .toContain(famiglia.split(",")[0]!);
      const s = await previsione();
      provati.push(`${famiglia}=${s}`);
      if (Math.abs(s) > Math.abs(ostile.scarto)) ostile = { famiglia, scarto: s };
    }

    expect(
      Math.abs(ostile.scarto),
      `nessuna famiglia disponibile sposta la cifra, quindi il controllo qui sotto non controllerebbe niente. Provate: ${provati.join(", ")}`,
    ).toBeGreaterThan(0.5);

    // …e ADESSO si misura con la più ostile addosso. `famiglia` vuota vuol dire
    // che ha vinto lo stack dell'app: si toglie l'override e si misura quello.
    await page.addStyleTag({
      content: ostile.famiglia
        ? `[data-notification-count] { font-family: ${ostile.famiglia} !important; }`
        : `[data-notification-count] { font-family: revert !important; }`,
    });
    if (ostile.famiglia) {
      await expect
        .poll(async () => page.evaluate(() => {
          const d = document.querySelector("[data-notification-count]");
          return d ? getComputedStyle(d).fontFamily : "";
        }), { timeout: 5000 })
        .toContain(ostile.famiglia.split(",")[0]!);
    }
    const rif = await misura(page, a.id);
    expect(
      Math.abs(rif.badgeInk!.dCentro),
      `cifra centrata anche con ${ostile.famiglia || "lo stack dell'app"}, che senza cap-box cadrebbe a ${ostile.scarto}. Provate: ${provati.join(", ")}`,
    ).toBeLessThan(0.5);
  });

  test("GEO-4: il glifo del loader nasce su coordinate intere", async ({ page, request }) => {
    await resetPaneStore(request, [a.id, b.id]);
    await tabCarica(page, { unread: false });
    const m = await misura(page, a.id);
    // La matrice vecchia era larga 7,5 in una scatola da 16 → margine 4,25, e un
    // quadrato da 3px su un quarto di pixel non ha bordi: ha due colonne
    // sbiadite. L'onda è 10×12 in 16 → 3 e 2, interi.
    const marginX = (m.loader!.w - m.loaderGlifo!.w) / 2;
    const marginY = (m.loader!.h - m.loaderGlifo!.h) / 2;
    expect(Number.isInteger(marginX), `glifo largo ${m.loaderGlifo!.w} in una scatola da ${m.loader!.w}`).toBe(true);
    expect(Number.isInteger(marginY), `glifo alto ${m.loaderGlifo!.h} in una scatola da ${m.loader!.h}`).toBe(true);
    expect(m.loader!.dCentro, "loader centrato in verticale").toBe(0);
  });
});
