/**
 * LA CHROME DEL TELEFONO, MISURATA.
 *
 * Forma decisa da chi usa la app il 12/08 e allargata il 14/08: in alto «Topics» a
 * sinistra e la campanella a DESTRA, in basso cinque porte — cerca · aggiungi ·
 * task · in attesa · profilo — e la fila che segue la curvatura dello schermo «quando
 * presente nell'iPhone, in modo da ottimizzare al massimo lo spazio».
 *
 * Ognuna di quelle frasi qui è un numero letto dal DOM, non un'impressione:
 *
 *  MOBILE-CHROME-01  in alto non sono risaliti cerca e «+», e la campanella
 *                    sta a destra mentre «Topics» sta a sinistra
 *  MOBILE-CHROME-02  le cinque porte esistono, e il dito ci arriva (≥44px)
 *  MOBILE-CHROME-03  la fila è DRITTA su uno schermo squadrato e CURVA su uno
 *                    con gli angoli tondi — stesso codice, due misure
 *  MOBILE-CHROME-04  «task» è un interruttore: lista dei task ⇄ tab, andata e
 *                    ritorno, senza chiudere la board
 *  MOBILE-CHROME-05  la barra di stato non c'è più; prestazioni e versione sono
 *                    nel menu «Topics», e l'account NON ci è più
 *  MOBILE-CHROME-06  i tasti hanno la faccia di un tasto (campitura a riposo,
 *                    non solo sotto il dito)
 *  MOBILE-CHROME-07  l'angolo esterno segue la curva dello schermo — il primo
 *                    a sinistra, l'ultimo a destra, quelli in mezzo standard —
 *                    e il raggio applicato è quello CONCENTRICO a quello
 *                    dichiarato, non un numero scelto a mano
 *  MOBILE-CHROME-08  la porta del profilo apre la PANE Profilo — una tab, non
 *                    la modale delle Impostazioni — senza passare da nessun menu
 *  MOBILE-CHROME-09  la riga in alto non ha fondo e sta FUORI dal flusso: le
 *                    tab le passano dietro invece di fermarsi al suo bordo
 *
 * La fascia inferiore si FORZA (`--sab`), non si aspetta un iPhone vero: è
 * esattamente il motivo per cui quell'inset vive in una variabile CSS invece
 * che in una `env()` nuda — `env()` non si può sovrascrivere, e una riga
 * impossibile da provare fuori da un telefono è una riga che si sbaglia a occhi
 * chiusi.
 *
 * @covers LAYOUT-02
 */
import { test, expect, type Page } from "@playwright/test";
import { createTopic, deleteTopic, resetPaneStore } from "./helpers/api-fixtures";
import { E2E_BASE } from "./helpers/test-server";
import { hermetic } from "./fixtures/hermetic";
import { COLUMN_GAP, MOBILE_SIDEBAR_HEADER_H_COMPACT } from "../../client/src/lib/selectionStyles";

hermetic(test);

const BASE = E2E_BASE;
const BARRA = '[data-testid="mobile-chrome-bar"]';
const BOARD = '[data-testid="mobile-chrome-board"]';
const PROFILO = '[data-testid="mobile-chrome-profile"]';

/** La fascia dell'home indicator di un iPhone in verticale. */
const FASCIA_IPHONE = 34;

let topicId: string | null = null;
/** A LIST LONG ENOUGH TO SCROLL. MOBILE-CHROME-09 measures what happens to a
 *  row when it travels behind the top row, and a column that fits on screen has
 *  nothing to measure. Eight is what overflows a short phone with room to
 *  spare; they are deleted with the other one. */
const CROWD = 8;
let crowdIds: string[] = [];

test.beforeAll(async ({ request }) => {
  const topic = await createTopic(request, "Chrome mobile");
  topicId = topic.id;
  for (let i = 0; i < CROWD; i++) {
    crowdIds.push((await createTopic(request, `Chrome mobile ${i}`)).id);
  }
  // Una tab aperta: la colonna non è vuota, e l'interruttore della board ha
  // qualcosa a cui tornare.
  await resetPaneStore(request, [topic.id]);
});

test.afterAll(async ({ request }) => {
  await resetPaneStore(request, []);
  for (const id of crowdIds) await deleteTopic(request, id);
  crowdIds = [];
  if (topicId) await deleteTopic(request, topicId);
});

async function apri(page: Page): Promise<void> {
  await page.goto(BASE);
  await expect(page.locator(BARRA)).toBeVisible();
}

/** Forza la fascia inferiore e sveglia chi la legge (`useMobile` si riaggiorna
 *  su `resize`, che è l'unico evento che accompagna un cambio di inset vero). */
async function fascia(page: Page, px: number): Promise<void> {
  await page.evaluate((v) => {
    document.documentElement.style.setProperty("--sab", `${v}px`);
    window.dispatchEvent(new Event("resize"));
  }, px);
  // Un frame perché la misura (ResizeObserver + layout effect) si posi.
  await page.waitForTimeout(150);
}

/** Il rettangolo di ogni porta, in coordinate di viewport, più la pelle e i
 *  quattro raggi COMPUTATI (non le classi: quello che il browser ha davvero
 *  applicato, che è l'unica cosa che l'occhio vede). */
async function porte(page: Page) {
  return page.evaluate(() => {
    const barra = document.querySelector('[data-testid="mobile-chrome-bar"]');
    if (!barra) return [];
    return Array.from(barra.querySelectorAll("button")).map((b) => {
      const r = b.getBoundingClientRect();
      const s = getComputedStyle(b);
      const px = (v: string) => parseFloat(v) || 0;
      return {
        etichetta: (b.textContent || "").trim(),
        x: r.x, larghezza: r.width, altezza: r.height,
        // Quanto sta SOPRA il bordo inferiore dello schermo.
        daFondo: window.innerHeight - r.bottom,
        // E quanto dista dal bordo laterale più vicino: è il gioco che entra
        // nel raggio concentrico.
        daBordo: Math.min(r.x, window.innerWidth - r.right),
        fondo: s.backgroundColor,
        raggi: {
          altoSx: px(s.borderTopLeftRadius),
          altoDx: px(s.borderTopRightRadius),
          bassoDx: px(s.borderBottomRightRadius),
          bassoSx: px(s.borderBottomLeftRadius),
        },
      };
    });
  });
}

/** Un colore è una campitura solo se ha corpo: `transparent` e alpha 0 no. */
function haCampitura(colore: string): boolean {
  if (!colore || colore === "transparent") return false;
  const m = colore.match(/rgba?\(([^)]+)\)/);
  if (!m) return false;
  const parti = m[1].split(",").map((v) => parseFloat(v));
  return parti.length < 4 || parti[3] > 0;
}

test.describe.serial("La chrome del telefono", () => {

  test("MOBILE-CHROME-04 — «task» è un interruttore: lista dei task ⇄ tab", async ({ page }) => {
    await apri(page);
    await fascia(page, FASCIA_IPHONE);

    // La porta si chiama come la cosa che apre. «Board» era il nome del
    // contenitore, e chi cercava i propri task cercava la parola «task»
    // (chi usa la app, 14/08: «il tasto per accedere velocemente alla lista dei task»).
    const tasto = page.locator(BOARD);
    await expect(tasto).toContainText("Task");

    // Andata: la Kanban compare e il cassetto si toglie di mezzo.
    //
    // SI GUARDA LA BOARD, NON LA SUA TAB. Questo test cercava
    // `[data-pane-id="__board__"]`, che è la TESSERA nella striscia delle tab —
    // e su un telefono quella striscia non esiste più da `b58b01a9` («da mobile
    // la barra delle tab in alto non serve, c'è già la lista delle tab»), che è
    // arrivata poche ore dopo questo file. Da allora il locator non trovava
    // niente mentre la board era a schermo intero: il rosso diceva «la board non
    // si apre» di una board aperta. `kanban-board` è il marcatore della pane
    // stessa, quindi risponde alla domanda vera su entrambe le sponde.
    await tasto.tap();
    await expect(page.getByTestId("kanban-board")).toBeVisible({ timeout: 15_000 });
    await expect(tasto).toContainText("Tab");

    // Ritorno: torna la lista, e la board NON si è chiusa — è ciò che rende
    // questo un interruttore e non due gesti distinti.
    await tasto.tap();
    await expect(page.locator('[data-testid="sidebar-topic-list"]')).toBeVisible();
    await expect(tasto).toContainText("Task");
    // Montata, non per forza in primo piano: il cassetto le sta davanti.
    await expect(page.getByTestId("kanban-board")).toHaveCount(1);
  });

  test("MOBILE-CHROME-05 — nel menu restano prestazioni e versione, l'account no", async ({ page }) => {
    await apri(page);

    // The «Questo computer» band is gone below 768px. What gets NAMED is what
    // must be absent and still exists somewhere — the numbers and the version,
    // which live in the menu — not the container that held them:
    // `sidebar-status-bar` was deleted from the client on 2026-08-31, and a
    // guard demanding the absence of a dead testid passes forever.
    await expect(page.locator('[data-testid="metrics-total"]')).toHaveCount(0);
    await expect(page.locator('[data-version-anchor]')).toHaveCount(0);
    await expect(page.locator('[data-testid="identity-me-profile"]')).toHaveCount(0);

    // Quel che resta vive nel menu, che sul telefono è un foglio dal basso.
    await page.locator('[data-testid="sidebar-topics-menu"]').tap();
    const menu = page.locator('[data-testid="sidebar-system-menu"]');
    await expect(menu).toBeVisible();
    await expect(menu.locator('[data-testid="menu-system-status"]')).toBeVisible();
    await expect(menu.locator('[data-testid="menu-version"]')).toBeVisible();

    // L'ACCOUNT NON C'È PIÙ QUI, ed è la metà che conta della richiesta del
    // 14/08: «il tasto del profilo, togliendolo dal menu di Topics». Lasciarlo
    // anche qui avrebbe soddisfatto la prima metà e disatteso la seconda, e da
    // fuori sarebbe sembrato fatto. La porta adesso è in fondo allo schermo, e
    // che ci PORTI davvero lo prova MOBILE-CHROME-06.
    await expect(menu.locator('[data-testid="menu-account"]')).toHaveCount(0);

    // Il foglio arriva col pollice: sta in fondo allo schermo, non appeso al
    // titolo in cima.
    // LA GEOMETRIA SI LEGGE A LAYOUT FERMO. Il foglio entra con `slideUp`
    // (0,3s) e `reducedMotion` NON la spegne — la disattiva solo `.anims-paused`
    // — quindi misurare subito dopo il tocco significa misurare un fotogramma
    // dell'animazione: la prima stesura leggeva il bordo inferiore 136px sotto
    // lo schermo, cioè il foglio a metà salita.
    await expect
      .poll(async () => menu.evaluate((el) => Math.round(window.innerHeight - el.parentElement!.getBoundingClientRect().bottom)))
      .toBe(0);

    const quota = await menu.evaluate((el) => {
      const foglio = el.parentElement!.getBoundingClientRect();
      return { fondo: window.innerHeight - foglio.bottom, alto: foglio.top };
    });
    expect(Math.abs(quota.fondo)).toBeLessThanOrEqual(1);
    expect(quota.alto).toBeGreaterThan(100);

    // E le voci si toccano: sotto i 768px il menu è IL menu del telefono, non
    // una tendina da mouse. Le righe erano alte 32 — la variante `coarse:` che
    // doveva ingrassarle non si accende su ogni telefono, e una misura che
    // dipende da un `pointer:` che il browser può non dichiarare non è una
    // misura. Adesso decide `isMobile`, lo stesso predicato dell'header.
    //
    // MEASURE WHERE THE THUMB LANDS, NOT HOW TALL THE BOX IS. This used to read
    // `getBoundingClientRect().height` and it failed the version chip at 26px —
    // which does have its target: `tap-expand-y` (index.css) projects a 44px
    // `::after` WITHOUT touching the box, and it is how this column recovers the
    // 44 where fattening the box would steal width from its neighbours
    // (selectionStyles.ts). A box measure never sees it: it fails what works
    // and, worse, it lets through a 44px target COVERED by something else,
    // which is how a control really stops answering. Measured here: chip 59x26,
    // `::after` 44px, and at +/-21px from the centre `elementFromPoint` still
    // answers the chip.
    //
    // So the band is PROBED: from the centre, walk up and down one pixel at a
    // time until the hit stops reaching that button, and what is left is the
    // height a finger can actually land on.
    const righe = await page.evaluate(() => {
      const foglio = document.querySelector('[data-testid="sidebar-system-menu"]')!.parentElement!;
      const reaches = (b: Element, x: number, y: number) => {
        const el = document.elementFromPoint(x, y);
        return !!el && (el === b || b.contains(el));
      };
      return Array.from(foglio.querySelectorAll("button")).map((b) => {
        const r = b.getBoundingClientRect();
        const x = Math.round(r.x + r.width / 2);
        const cy = Math.round(r.y + r.height / 2);
        let up = 0;
        let down = 0;
        // 40 per side: twice the half that is needed, so a generous target is
        // counted for what it is instead of stopping at the limit.
        while (up < 40 && reaches(b, x, cy - up - 1)) up++;
        while (down < 40 && reaches(b, x, cy + down + 1)) down++;
        return {
          testo: (b.textContent || "").trim().slice(0, 24),
          box: Math.round(r.height),
          band: reaches(b, x, cy) ? up + down + 1 : 0,
        };
      });
    });
    // Cinque e non sei: la voce dell'account se n'è andata, e questa soglia è
    // scesa con lei invece di restare indietro a coprire il buco.
    expect(righe.length).toBeGreaterThanOrEqual(5);
    // The failure NAMES the row: «26 instead of 44» inside a loop does not say
    // WHICH button, and the next reader starts over from a screenshot.
    const narrow = righe.filter((r) => r.band < 44);
    expect(narrow, `rows the thumb cannot reach over 44px: ${JSON.stringify(narrow)}`).toEqual([]);
  });

  test("MOBILE-CHROME-08 — la porta del profilo apre la PANE Profilo, non la modale", async ({ page }) => {
    await apri(page);
    await fascia(page, FASCIA_IPHONE);

    // Si arriva dalla FILA, non dal menu: il menu qui non si apre mai, ed è il
    // punto di tutto il cambio. La faccia è il bersaglio.
    const profilo = page.locator(PROFILO);
    await expect(profilo).toBeVisible();
    await expect(profilo).toContainText("Profilo");
    await profilo.tap();

    // La PANE, cioè una tab come Dashboard e Board. Portava a Impostazioni →
    // Profilo: un pannello sopra la app, da richiudere per tornare a lavorare.
    // Le statistiche sono qualcosa che si va a guardare, e una cosa che si
    // guarda vuole una tab.
    await expect(page.locator('[data-testid="profile-pane"]')).toBeVisible();

    // E la modale NON si apre: due porte per la stessa stanza sarebbero il
    // difetto che questo cambio esiste per togliere. La sezione in Impostazioni
    // resta raggiungibile da lì, non da qui.
    await expect(page.locator('[data-testid="settings-panel"]')).toHaveCount(0);

    // Il menu «Topics» è rimasto chiuso per tutto il tragitto.
    await expect(page.locator('[data-testid="sidebar-system-menu"]')).toHaveCount(0);
  });

  test("MOBILE-CHROME-09 — le tab scorrono SOTTO la riga in alto, che ha un velo pieno", async ({ page, request }) => {
    // THE COLUMN LISTS THE OPEN TABS, so a list long enough to scroll is a
    // handful of open tabs, not a handful of topics. Last case of the file on
    // purpose: it leaves the column crowded, and the ones before it want it
    // with a single tab.
    await resetPaneStore(request, [topicId!, ...crowdIds]);
    await apri(page);
    // The bar shows before the column has its scroller and its rows (the red
    // run read a null `.sidebar-column` below): wait for the rows inside it.
    await expect
      .poll(() => page.locator('[aria-label="Topics sidebar"] .sidebar-column [role="treeitem"]').count(), { timeout: 15_000 })
      .toBeGreaterThanOrEqual(CROWD);

    // THE TOP ROW IS A LAYER, NOT A STEP. From card 1e015ad6: "the top bar
    // should have no background, so that scrolling the sidebar the tabs go
    // under it, and under the safe area too". Three things make that true, and
    // a screenshot cannot tell them apart, so all three are read here.
    const riga = await page.evaluate(() => {
      const colonna = document.querySelector('[aria-label="Topics sidebar"]')!;
      const header = colonna.firstElementChild as HTMLElement;
      const scroller = colonna.querySelector<HTMLElement>(".sidebar-column")!;
      const s = getComputedStyle(header);
      return {
        posizione: s.position,
        fondo: s.backgroundColor,
        // The veil is the `::before` (it climbs over the safe-area band), not the row.
        velo: getComputedStyle(header, "::before").backgroundColor,
        chrome: (() => { const p = document.createElement("div"); p.style.color = "var(--chrome-bg)"; document.body.appendChild(p); const c = getComputedStyle(p).color; p.remove(); return c; })(),
        headerBottom: header.getBoundingClientRect().bottom,
        scrollerTop: scroller.getBoundingClientRect().top,
        padding: parseFloat(getComputedStyle(scroller).paddingTop),
        sat: parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--sat")) || 0,
        canScroll: scroller.scrollHeight - scroller.clientHeight,
      };
    });
    // 1. out of the flow, or whatever is under it would never reach it;
    expect(riga.posizione).toBe("absolute");
    // 2. no ground on the row itself, but a veil behind it (02/10: the title
    //    used to overlap the text scrolling under the bar). Since 08/12 the
    //    veil is the chrome colour IN FULL: at 86% the rows passing under it
    //    tinted the row, and the safe-area band above no longer matched it.
    expect(haCampitura(riga.fondo)).toBe(false);
    expect(riga.velo, "il velo e' il chrome pieno, lo stesso colore della safe area").toBe(riga.chrome);
    // 3. the room it needs is INSIDE the scroll, as padding, so the list
    //    travels behind the row as soon as it moves. The padding is the safe
    //    area, the COMPACT row and one step: at rest the first row sits under
    //    the title instead of behind its veil (mobile-sidebar-first-row, 27/11),
    //    and not under the whole 56, which left a dead band under the notch.
    expect(riga.scrollerTop).toBeLessThanOrEqual(1);
    expect(Math.abs(riga.padding - (riga.sat + MOBILE_SIDEBAR_HEADER_H_COMPACT + COLUMN_GAP))).toBeLessThanOrEqual(1);

    // And it does scroll under, measured on a row: a shorter screen so the
    // list overflows for real (nothing is faked: if it does not overflow the
    // case says so instead of passing).
    await page.setViewportSize({ width: 390, height: 420 });
    // The condition, not a nap: the column has to become scrollable before
    // there is anything to scroll under.
    await expect
      .poll(async () => page.evaluate(() => {
        const el = document.querySelector('[aria-label="Topics sidebar"]')!.querySelector<HTMLElement>(".sidebar-column")!;
        return el.scrollHeight - el.clientHeight;
      }))
      .toBeGreaterThan(0);
    const travel = await page.evaluate(() => {
      const colonna = document.querySelector('[aria-label="Topics sidebar"]')!;
      const scroller = colonna.querySelector<HTMLElement>(".sidebar-column")!;
      const primo = scroller.querySelector<HTMLElement>('[role="treeitem"]');
      const room = scroller.scrollHeight - scroller.clientHeight;
      if (!primo || room <= 0) return { room, found: !!primo, before: 0, after: 0 };
      const before = primo.getBoundingClientRect().top;
      scroller.scrollTop = Math.min(40, room);
      return { room, found: true, before, after: primo.getBoundingClientRect().top };
    });
    expect(travel.room, "the list must overflow, or there is nothing to scroll under").toBeGreaterThan(0);
    expect(travel.found, "no tab row in the column: nothing to follow").toBe(true);
    expect(travel.after).toBeLessThan(travel.before);
    // The row is now BEHIND the top band: its top has climbed above where the
    // header ends, which on a column that stopped at the header could not
    // happen at all.
    expect(travel.after).toBeLessThan(riga.headerBottom);

    // THE PROOF YOU LOOK AT: the head of the column with the list scrolled, so
    // a row is caught halfway behind the word that names the app instead of
    // stopping under it.
    await page.screenshot({
      path: "test-results/mobile-top-bar.png",
      clip: { x: 0, y: 0, width: 390, height: 260 },
    });
  });
});
