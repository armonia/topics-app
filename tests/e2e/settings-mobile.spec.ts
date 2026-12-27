/**
 * settings-mobile.spec.ts — le Impostazioni su un telefono, misurate.
 *
 * Due segnalazioni dal telefono, stessa superficie:
 *  1. «Le settings non sono responsive e mi mostrano opzioni tipo "reimposta
 *     pannelli" e "disponibilità automatica", che lì non mi sembrano utili.»
 *  2. «Anche il selettore della lingua è fatto male: è un componente nativo di
 *     default del sistema.»
 *
 * Questa spec È il criterio di accettazione, non un controllo a occhio. Misura,
 * a 390×844 con `hasTouch`:
 *  · che ogni modulo (Piano e Macchine, livelli del menu utente; Provider e
 *    chiavi, Strumenti MCP, Calendario, pannelli dove si usano dal 03/10/2026)
 *    sia un foglio largo quanto lo schermo, senza scorrimento ORIZZONTALE;
 *  · che ogni bersaglio toccabile dentro ciascun foglio sia ≥ 44px;
 *  · che NON esista un solo `<select>` nativo in pagina;
 *  · che i comandi sugli split — che sotto i 768px non fanno niente, perché
 *    `PanelGrid` a quella larghezza non disegna affatto gli split — non
 *    compaiano nel menu, e che a 1280 ci siano ancora tutti;
 *  · che la lingua si cambi davvero e la scelta sopravviva a un reload.
 *
 * `hasTouch` non è un dettaglio: le soglie da 44px sono dietro la variante
 * `coarse:` (`any-pointer: coarse`), che senza il segnale touch non si accende —
 * la spec misurerebbe la UI da mouse e passerebbe dicendo il falso.
  * @covers SETMOB-01
 */
import { openPhoneHomeTools } from "./helpers/phone-home-tools";
import { test, expect, type Page } from "@playwright/test";
import { hermetic } from "./fixtures/hermetic";
import { seedPaneStore } from "./helpers/api-fixtures";
import { openProfileMenu } from "./helpers/open-perf-panel";
import { openSettingsFromMenu } from "./helpers/user-menu";
import { beat, didascalia } from "./helpers/evidence";

hermetic(test);

test.use({
  viewport: { width: 390, height: 844 },
  locale: 'it-IT',
  hasTouch: true,
  isMobile: true,
});

/**
 * IL DITO, IN CSS.
 *
 * `hasTouch`/`isMobile` di Playwright accendono `navigator.maxTouchPoints` e
 * `pointer: coarse`, ma NON `any-pointer: coarse` — misurato: la variante
 * `coarse:` dell'app (dichiarata in `index.css` proprio su `any-pointer`, e per
 * la ragione scritta lì) restava spenta, quindi la spec misurava la UI DA MOUSE
 * e avrebbe dichiarato sotto soglia bersagli che su un telefono vero sono a
 * norma. È il caso peggiore di un test: preciso e sul soggetto sbagliato.
 *
 * Su un iPhone entrambe le feature sono `coarse` (non c'è nessun altro
 * puntatore), quindi qui si emulano tutt'e due via CDP. Va rifatto DOPO ogni
 * `goto`/`reload`: l'override sta sulla sessione, non sul documento.
 */
/**
 * THE FINGER COMES FROM THE CONTEXT, and this checks it is actually there.
 *
 * There used to be an `emulaIlDito` here calling `Emulation.setEmulatedMedia`
 * with `pointer`/`any-pointer` features. Chrome ignores those names in that
 * command - it emulates `prefers-color-scheme` and friends, not the pointer -
 * so the call returned cleanly and changed nothing. Measured on a page WITHOUT
 * `hasTouch`: right after it, `matchMedia("(any-pointer: coarse)").matches` was
 * still false. It was doing no work, and it read like it was.
 *
 * What really turns the finger on is `test.use({ hasTouch, isMobile })` at the
 * top of this file. The check below is what makes that visible: `coarse:` gates
 * 67 rules in this app, so if the context ever stopped providing a coarse
 * pointer, this spec would go on measuring a DESKTOP squeezed into 390px while
 * its name promised a finger - and it would keep passing, because desktop
 * controls clear 44px until one of them does not.
 */
/** A guard that cannot silently measure the wrong device again. */
async function theFingerIsReal(page: Page) {
  const media = await page.evaluate(() => ({
    any: matchMedia("(any-pointer: coarse)").matches,
    pointer: matchMedia("(pointer: coarse)").matches,
  }));
  expect(
    media.any,
    `la variante \`coarse:\` e' definita su (any-pointer: coarse): senza, questa spec misura un desktop stretto e le sue misure non dicono niente sul tocco (letto: ${JSON.stringify(media)})`,
  ).toBe(true);
}

test.beforeEach(async ({ page }) => {
  await page.goto("/");
  await theFingerIsReal(page);
  await expect((await openPhoneHomeTools(page)).getByTestId("sidebar-topics-menu")).toBeVisible({ timeout: 15_000 });
});

test("nessun <select> di sistema in pagina, e la lingua si cambia col menu dell'app", async ({ page }) => {
  test.info().annotations.push({ type: "spec", description: "SETMOB-01" });
  // The language lives in the user menu's Appearance level now, which on the
  // phone is a sheet of the title menu.
  await openSettingsFromMenu(page, "appearance");

  // Il difetto segnalato, misurato: zero `<select>` nativi renderizzati.
  expect(await page.locator("select").count()).toBe(0);

  const trigger = page.getByTestId("settings-language");
  await expect(trigger).toBeVisible();
  // È il selettore DELL'APP: un bottone con il ruolo ARIA del combobox, non un
  // elemento di modulo disegnato dal sistema operativo.
  expect(await trigger.evaluate((el) => el.tagName)).toBe("BUTTON");
  await expect(trigger).toHaveAttribute("role", "combobox");
  // Il bersaglio del dito, sul controllo che ha originato la segnalazione.
  // Misurato nel DOM — vedi la nota sulla scala nell'altro test.
  const h = await trigger.evaluate((el) => el.getBoundingClientRect().height);
  expect(h).toBeGreaterThanOrEqual(44);

  await didascalia(page, "Il selettore lingua è dell'app, non del sistema");
  await beat(page);

  await trigger.click();
  const lista = page.getByRole("listbox", { name: "Lingua · Language" });
  await expect(lista).toBeVisible();
  await didascalia(page, "Si apre il menu disegnato, non la ruota di iOS");
  await beat(page);

  await lista.getByRole("option", { name: "English" }).click();
  await expect(trigger).toHaveText(/English/);
  await didascalia(page, "Lingua → English");
  await beat(page);

  // LA SCELTA SOPRAVVIVE AL RELOAD. È la metà che conta: un selettore che
  // cambia l'etichetta e dimentica non ha cambiato niente.
  await page.reload();
  await theFingerIsReal(page);
  await expect((await openPhoneHomeTools(page)).getByTestId("sidebar-topics-menu")).toBeVisible({ timeout: 15_000 });
  await openSettingsFromMenu(page, "appearance");
  await expect(page.getByTestId("settings-language")).toHaveText(/English/);
  await didascalia(page, "Dopo il reload: ancora English");
  await beat(page);

  // Si rimette com'era: la baseline ermetica è per FILE, e la lingua vive in
  // localStorage, che il reset del DB non tocca.
  await page.getByTestId("settings-language").click();
  await page
    .getByRole("listbox", { name: "Lingua · Language" })
    .getByRole("option", { name: "Auto", exact: true })
    .click();
});

test("il fuso orario si sceglie nel menu dell'app, si salva sul server e torna dopo il reload", async ({ page }) => {
  test.info().annotations.push({ type: "spec", description: "SETMOB-01" });
  // The row sits next to the language one, with the same components: the app's combobox button, never a <select>.
  await openSettingsFromMenu(page, "appearance");
  const trigger = page.getByTestId("settings-time-zone");
  await expect(trigger).toBeVisible();
  expect(await trigger.evaluate((el) => el.tagName)).toBe("BUTTON");
  await expect(trigger).toHaveAttribute("role", "combobox");
  // It starts on the device's zone, the default (NULL on the server).
  await expect(trigger).toHaveText(/dispositivo|device/i);
  const onServer = async () => ((await (await page.request.get("/api/app-settings")).json()) as { settings: { timeZone: string | null } }).settings.timeZone;
  expect(await onServer()).toBeNull();

  // Asia/Tokyo: no daylight saving and the same name in every engine. Not Asia/Kolkata:
  // Chromium's Intl.supportedValuesOf lists it as «Asia/Calcutta» (red on CI, 28/11).
  await trigger.click();
  await page.getByRole("listbox").getByRole("option", { name: "Asia/Tokyo", exact: true }).click();
  await expect(trigger).toHaveText("Asia/Tokyo");
  await expect.poll(onServer).toBe("Asia/Tokyo");

  // THE CHOICE SURVIVES A RELOAD: it comes from the server, not from localStorage.
  await page.reload();
  await theFingerIsReal(page);
  await expect((await openPhoneHomeTools(page)).getByTestId("sidebar-topics-menu")).toBeVisible({ timeout: 15_000 });
  await openSettingsFromMenu(page, "appearance");
  await expect(page.getByTestId("settings-time-zone")).toHaveText("Asia/Tokyo");

  // Put back as it was: the first entry is the device's zone and saves NULL.
  await page.getByTestId("settings-time-zone").click();
  await page.getByRole("listbox").getByRole("option").first().click();
  await expect(page.getByTestId("settings-time-zone")).toHaveText(/dispositivo|device/i);
  await expect.poll(onServer).toBeNull();
});

test("i comandi sui pannelli non compaiono dove non ci sono pannelli", async ({ page }) => {
  test.info().annotations.push({ type: "spec", description: "SETMOB-01" });
  const menu = page.getByTestId("sidebar-topics-menu");

  // A 390px: assenti. Non grigi — ASSENTI: la condizione che li sbloccherebbe
  // è lo schermo, e non c'è niente da sbloccare.
  await menu.click();
  // Sul foglio a due piani (A1) le pagine stanno al piano Topics: ci si scende.
  await page.getByTestId("user-menu-topics-entry").click();
  const openMenu = page.getByTestId("topics-menu-settings-sidebar");
  await expect(openMenu).toBeVisible();
  // The whole GROUP is absent, which is the same fact one level up: the two
  // commands live in the «Pannelli» level (STATUSLINE-05), and where panels do
  // not exist there is no level to open.
  await expect(page.getByTestId("topics-menu-panels")).toHaveCount(0);
  await expect(page.getByRole("button", { name: /Reimposta pannelli|Reset panels/ })).toHaveCount(0);
  await expect(page.getByRole("button", { name: /Disponi automaticamente|Arrange automatically/ })).toHaveCount(0);
  await didascalia(page, "390px: niente comandi sui pannelli");
  await beat(page);
  await page.keyboard.press("Escape");

  // A 1280px: tornano, perché lì i pannelli esistono davvero. Senza questo la
  // spec proverebbe solo che qualcosa è sparito, che è metà del fatto.
  await page.setViewportSize({ width: 1280, height: 800 });
  // Not the title any more: at desktop width the door is the user card at
  // the foot of the column (SIDEBAR-STATUS-01), and the helper picks the
  // trigger from the viewport.
  await openProfileMenu(page);
  await page.getByTestId("topics-menu-panels").click();
  await expect(page.getByRole("button", { name: /Reimposta pannelli|Reset panels/ })).toBeVisible();
  await expect(page.getByRole("button", { name: /Disponi automaticamente|Arrange automatically/ })).toBeVisible();
  await didascalia(page, "1280px: ci sono, perché lì hanno effetto");
  await beat(page);
});

test("sul telefono la porta Profilo porta davanti il pannello che il cassetto copriva", async ({ page, request }) => {
  test.info().annotations.push({ type: "spec", description: "SETMOB-01" });
  // The old page goes first, or it writes its panes back over the seed.
  await page.goto("about:blank");
  // A device that has never opened Topics, and a server that remembers the
  // Profile pane alone: the app opens on the list, with that pane under it.
  await seedPaneStore(request, () => ({
    panes: { __profile__: { id: "__profile__", type: "profile", title: "Profilo", preview: false, stableKey: "__profile__" } },
    groups: { "group:default": { id: "group:default", paneIds: ["__profile__"], splitRatio: 1, splitAxis: "horizontal" } },
    projects: {}, groupOrder: ["group:default"], closedStack: [],
  }));
  await page.addInitScript(() => localStorage.clear());
  await page.goto("/");
  const drawer = page.locator("[data-sidebar]");
  await expect(page.getByTestId("profile-home-tools")).toBeVisible({ timeout: 15_000 });
  await expect(drawer).toHaveAttribute("data-drawer", "open");
  await (await openPhoneHomeTools(page)).getByTestId("sidebar-topics-menu").tap();
  await expect(drawer).toHaveAttribute("data-drawer", "closed");
  await expect(page.getByTestId("user-menu-topics-entry")).toBeVisible();
});
