/**
 * ACCOUNTS AND QUOTAS (hub-smistamento, HUBBR-10 and HUBBR-11).
 *
 * The row under the plan in the menu with your name opens «Account e quote»:
 * at the top the decision on the hot account, then the Claude accounts of the
 * proxy with their commands, Codex and Muse read-only with the hub's unlock,
 * the reserve keys, the proxy's rotation and caps, the brake. Every command reaches the fake service it belongs to
 * (the proxy for the accounts, the hub for the unlock and the background stop)
 * and the view shows what it reads back. The card with your name carries the
 * hottest quota (92% of the week in the fixture), and so does the profile
 * door of the phone's bottom row («92%»); the row and the view's
 * header count the same accounts (the proxy has one the hub's pace has not).
 * Past the bars, as the hub's page had them: the proxy's probes and queue in
 * the header, under each window its slices through the proxy or outside it,
 * its trend and its figures, the hub's pace dial and forecast, the 24 hours,
 * the per-model window and the bonus, the priority's own minus and plus, the
 * login and who spent the last 24 hours one click away, and a card for the
 * Codex account whose login died (no quota, so no other card). The plan's API
 * credit ending within the week shows on its card, after the window's
 * sentence, and in a band at the top, with its cents; a credit that renews
 * says so and stays out of the band; the per-model window says when it
 * resets, with the whole date; Codex says its subscription is active; Muse's
 * subscription expired says so in place of the unlock, with no forecast and
 * no tick of the week gone. An account is archived (never the one in use),
 * listed under «Archiviati» with a restore button like the commands beside
 * it, and restored; the reserve keys switch off and on.
 * The Notifications level
 * carries the proxy's own alerts. With the hub gone the bars stay under the
 * band, and after a reload nothing of the hub is left.
 *
 * The hub is a fake (helpers/fake-hub.ts) on the port the test server reads;
 * it also answers for the Claude proxy. The real :3360 and :3335 are never
 * touched, and the names are placeholders.
 *
 * Mutation: with `commandRequest` (lib/accountQuotas.ts) sending «switch» to
 * the hub instead of the proxy, the card's use command is red (the account
 * stays ready); with the rules drawn from what was written instead of what was
 * read back, «a cap written and read back» is red (the fake ignores 77).
 *
 * The shots are taken in the mockups' workspace (helpers/shot-scene.ts):
 * acme-web and studio-x with their chats in the sidebar, a chat with messages.
 *
 * Video on: the recording is the proof. The screenshots of the built surface go
 * to the test's output (`vero-account-e-quote-*.png`): the menu with the row
 * and the view, dark and light, and the phone.
 *
 * @covers HUBBR-10
 * @covers HUBBR-11
 */
import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { hermetic } from "./fixtures/hermetic";
import { resetPaneStore } from "./helpers/api-fixtures";
import { openMainChat, openSceneInSidebar, seedScene, type Scene } from "./helpers/shot-scene";
import { goToApp } from "./helpers";
import { openProfileMenu } from "./helpers/open-perf-panel";
import { startFakeHub, type FakeHub } from "./helpers/fake-hub";
import { ARCHIVED_NOTE, CODEX_SUBSCRIPTION_SAY, MUSE_SUBSCRIPTION_SAY, apiCreditEnds, apiCreditRenews, fableReset } from "./helpers/fake-hub-accounts";
import { E2E_BASE, canonicalTmpRoot } from "./helpers/test-server";
import { VIDEO_ON } from "./video-evidence";
import { stubQuotaRate } from "./helpers/quota-rate";

hermetic(test);

test.beforeEach(({ page }) => stubQuotaRate(page));
test.use({ video: VIDEO_ON });
test.describe.configure({ mode: "serial", timeout: 150_000 });

const PANE = "accounts-pane";

async function waitForHub(request: APIRequestContext): Promise<void> {
  await expect.poll(async () => {
    const snap = (await (await request.get(`${E2E_BASE}/api/hub-live`)).json()) as Record<string, { data?: unknown[] }>;
    return Array.isArray(snap.pace?.data) ? snap.pace.data.length : -1;
  }, { timeout: 30_000, message: "the live reader never read the fake hub" }).toBe(3);
}

async function waitForHubDown(request: APIRequestContext): Promise<void> {
  await expect.poll(async () => {
    const snap = (await (await request.get(`${E2E_BASE}/api/hub-live`)).json()) as Record<string, { error?: string }>;
    return typeof snap.pace?.error;
  }, { timeout: 30_000 }).toBe("string");
}

async function openFromMenu(page: Page): Promise<void> {
  await openProfileMenu(page);
  await page.getByTestId("menu-account-quotas").click();
  await expect(page.getByTestId(PANE)).toBeVisible({ timeout: 20_000 });
}

/** «DD/MM» as the browser writes it, in its own timezone: the credit's end is drawn there. */
async function dayMonth(page: Page, ms: number): Promise<string> {
  return page.evaluate((t) => new Intl.DateTimeFormat("it-IT", { day: "2-digit", month: "2-digit" }).format(t), ms);
}

/** The whole pane, not only what fits: the viewport grows by what the pane scrolls, for one shot. */
async function fullPaneShot(page: Page, path: string): Promise<void> {
  const size = page.viewportSize()!;
  const hidden = await page.getByTestId(PANE).evaluate((el) => el.scrollHeight - el.clientHeight);
  await page.setViewportSize({ width: size.width, height: size.height + Math.max(0, hidden) });
  await page.screenshot({ path });
  await page.setViewportSize(size);
}

/** Opens the view the way the phone does (no menu row needed): the event the app listens to, until the pane is there. */
async function openByEvent(page: Page): Promise<void> {
  await expect.poll(() => page.evaluate(() => {
    window.dispatchEvent(new CustomEvent("topics:open-utility", { detail: { type: "accounts" } }));
    return document.querySelector('[data-testid="accounts-pane"]') !== null;
  }), { timeout: 20_000 }).toBe(true);
}

const card = (page: Page, name: string) => page.getByTestId(PANE).locator(`[data-testid="account-card"][data-account="${name}"]`);
const metered = (page: Page, provider: string) => page.getByTestId(PANE).locator(`[data-testid="metered-card"][data-provider="${provider}"]`);

test.describe("accounts and quotas", () => {
  let hub: FakeHub | null = null;
  let scene: Scene | null = null;

  test.beforeAll(async ({ request }) => {
    scene = await seedScene(request, `${canonicalTmpRoot()}/e2e-account-quotas-${Date.now().toString(36)}`);
    hub = await startFakeHub();
    await waitForHub(request);
  });
  test.afterAll(async ({ request }) => {
    await hub?.close();
    await scene?.cleanup(request);
  });

  // Each test starts on the scene alone: a view opened by the test before
  // stays a tab, and clicking its row again would only focus that tab.
  test.beforeEach(async ({ request }) => {
    if (!scene) return;
    await resetPaneStore(request, []);
    await openSceneInSidebar(request, scene);
  });

  test("past the bars: probes and queue, where each window went, its trend, the hub's pace and forecast, the login", async ({ page }, testInfo) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.emulateMedia({ colorScheme: "dark" });
    await goToApp(page);
    await openFromMenu(page);
    const pane = page.getByTestId(PANE);

    // The proxy's probes of the week and its queue now, beside the header.
    await expect(pane.getByTestId("accounts-probes")).toHaveText("19.952 sonde in 7 giorni · circa 159 k token di overhead", { timeout: 20_000 });
    await expect(pane.getByTestId("accounts-queue")).toHaveText("Coda: 3 in corso, 2 in fila");

    // Under the week of the account in use: its slices (through the proxy, outside it, not measured), its trend, its figures.
    const a = card(page, "prof-a");
    const week = a.locator('[data-testid="account-trail"][data-span="week"]');
    await expect(week.getByTestId("account-strip").locator("i")).toHaveCount(12, { timeout: 20_000 });
    await expect(week.locator('[data-band="mine"]')).toHaveCount(4);
    await expect(week.locator('[data-band="outside"]')).toHaveCount(1);
    await expect(week.locator('[data-band="unknown"]')).toHaveCount(2);
    await expect(week.locator('[data-band="outside"]')).toHaveAttribute("title", /\+4% di quota senza traffico dal proxy: esterno/);
    await expect(week.getByTestId("account-spark")).toHaveAttribute("data-points", "7");
    await expect(week.getByTestId("account-figures")).toHaveAttribute("data-verdict", "measured");
    await expect(week.getByTestId("account-figures")).toContainText("60% interno · 40% esterno");
    await expect(week.getByTestId("account-figures")).toContainText(/token interni · (≈[\d,.]+%|<0,01%|-) sett\. · ultimi 7 giorni/);
    await expect(week.getByTestId("account-figures")).toContainText(/I\/O · .* cache/);
    // Five hours measured on a tenth of the window: an estimate, said as one.
    await expect(a.locator('[data-testid="account-trail"][data-span="fiveH"]').getByTestId("account-figures")).toContainText("misurato sul 10% del periodo: circa 35% esterno");
    await expect(a.getByTestId("account-trail-legend")).toContainText("esterno (fuori dal proxy)");

    // The hub's pace dial and forecast; the 24 hours against the daily share, the per-model window, the bonus.
    await expect(a.getByTestId("account-dial")).toHaveAttribute("data-zone", "sopra");
    await expect(a.getByTestId("account-outlook-state")).toHaveText("sopra ritmo");
    await expect(a.getByTestId("account-outlook-end")).toHaveText("Fine sab 04:46");
    await expect(a.getByTestId("account-outlook-tokens")).toHaveText("Token ~360 M · 380 M/24 h");
    await expect(a.getByTestId("account-bar-extra")).toHaveCount(2);
    await expect(a.getByTestId("account-bar-extra").first()).toContainText("24 h");
    await expect(a.getByTestId("account-bar-extra").first().getByTestId("account-bar-mark")).toHaveAttribute("title", "quota giornaliera sostenibile: 14%");
    await expect(a.getByTestId("account-bar-extra").last()).toContainText("Fable");
    // The per-model window says when it resets, with the whole date as the hub writes it.
    await expect(a.getByTestId("account-model-reset")).toHaveText(`si azzera ${fableReset()}`);
    // The plan's API credit in its last week: what is left, when it ends, in amber, a reserve; and the band at the top.
    const ends = await dayMonth(page, apiCreditEnds());
    await expect(a.getByTestId("account-api")).toHaveAttribute("data-expiring", "true");
    await expect(a.getByTestId("account-bar-api")).toHaveAttribute("data-pct", "20");
    await expect(a.getByTestId("account-api")).toContainText("restano $199,85 su $250");
    await expect(a.getByTestId("account-api-ends")).toHaveText(`scade il ${ends}, tra 6 g`);
    await expect(a.getByTestId("account-api")).toContainText("riserva");
    // The credit sits after the window's sentence, not between the forecast and it.
    const [captionBox, apiBox] = await Promise.all([a.getByTestId("account-caption").boundingBox(), a.getByTestId("account-api").boundingBox()]);
    expect(apiBox!.y).toBeGreaterThanOrEqual(captionBox!.y + captionBox!.height);
    // The «riserva» chip is 16px and never makes its line taller than a text line under the bars (the per-model one).
    const lineHeights = await a.evaluate((el) => {
      const chip = el.querySelector<HTMLElement>('[data-testid="account-api-reserve"]')!;
      return { chip: chip.getBoundingClientRect().height, line: chip.parentElement!.getBoundingClientRect().height, model: el.querySelector<HTMLElement>('[data-testid="account-model-reset"]')!.getBoundingClientRect().height };
    });
    testInfo.annotations.push({ type: "measure", description: `api chip ${lineHeights.chip}px, api line ${lineHeights.line}px, model line ${lineHeights.model}px` });
    expect(lineHeights.chip).toBe(16);
    expect(lineHeights.line).toBe(lineHeights.model);
    // The spare account's monthly credit renews: said as such, no warning, not in the band.
    const spare = card(page, "prof-b").getByTestId("account-api");
    await expect(spare).toHaveAttribute("data-reset", "true");
    await expect(spare).toHaveAttribute("data-expiring", "false");
    await expect(spare.getByTestId("account-api-ends")).toHaveText(`si rinnova il ${await dayMonth(page, apiCreditRenews())}`);
    await expect(spare).toContainText("restano $80 su $100");
    const band = pane.getByTestId("accounts-expiring");
    await expect(band).toContainText("Credito API in scadenza entro 7 giorni: 1");
    await expect(band).toContainText(`lavoro@example.com: $199,85 non usati, scade il ${ends} (tra 6 g)`);
    await expect(band).not.toContainText("riserva@example.com");
    const [bandBox, gridBox] = await Promise.all([band.boundingBox(), pane.getByTestId("accounts-grid").boundingBox()]);
    expect(bandBox!.y).toBeLessThan(gridBox!.y);
    await expect(a.getByTestId("account-bonus")).toHaveText("restano $40 su $250 · si rinnova il 05/12");
    await expect(metered(page, "codex").getByTestId("account-dial")).toHaveAttribute("data-zone", "sotto");
    await expect(metered(page, "codex").getByTestId("account-outlook-end")).toHaveText("Fine al reset");
    await expect(metered(page, "codex").getByTestId("metered-subscription-say")).toHaveText(CODEX_SUBSCRIPTION_SAY);
    // Muse's plan is over: no pace, so no dial, no state, no forecast, no tick of the week gone on its bar.
    await expect(metered(page, "muse").getByTestId("account-bar-week")).toBeVisible();
    await expect(metered(page, "muse").getByTestId("account-dial")).toHaveCount(0);
    await expect(metered(page, "muse").getByTestId("account-outlook-state")).toHaveCount(0);
    await expect(metered(page, "muse").getByTestId("account-outlook")).toHaveCount(0);
    await expect(metered(page, "muse").getByTestId("account-outlook-end")).toHaveCount(0);
    await expect(metered(page, "muse").getByTestId("account-bar-mark")).toHaveCount(0);
    await expect(metered(page, "muse").getByTestId("metered-subscription-say")).toHaveCount(0);

    // The priority with its own minus and plus, written to the proxy.
    await card(page, "prof-b").getByTestId("account-priority-up").click();
    await expect.poll(() => hub!.posts).toContainEqual({ path: "priority", name: "prof-b", priority: 2 });
    await expect(card(page, "prof-b").getByTestId("account-priority")).toHaveAttribute("data-priority", "2", { timeout: 10_000 });
    await card(page, "prof-b").getByTestId("account-priority-down").click();
    await expect(card(page, "prof-b").getByTestId("account-priority")).toHaveAttribute("data-priority", "1", { timeout: 10_000 });

    // One click away: the login and the resets, the subscription page, who spent the last 24 hours.
    await a.getByTestId("account-more-toggle").click();
    const accessBox = a.getByTestId("account-access");
    await expect(accessBox.getByTestId("account-access-lines")).toContainText("Collegato dal 23 ott 2026.");
    await expect(accessBox.getByTestId("account-access-lines")).toContainText("Settimana: si azzera gio alle 13:00");
    await expect(accessBox.getByTestId("account-access-link")).toHaveAttribute("href", "https://claude.ai/settings/usage");
    await expect(accessBox.getByTestId("account-top-row")).toHaveCount(2);
    await expect(accessBox.getByTestId("account-top-row").first()).toContainText("acme-web");
    await expect(accessBox.getByTestId("account-top-row").first()).toContainText("77%");

    // The Codex account whose login died has its own card: no quota, the hub's words, where to log in again.
    const login = pane.locator('[data-testid="login-card"][data-account="vecchio@example.com"]');
    await expect(login).toBeVisible();
    await expect(login).toHaveAttribute("data-login", "scaduto");
    await expect(login).toContainText("accesso da rifare");
    await expect(login).toContainText("Accesso scaduto: esci e rientra.");

    await a.scrollIntoViewIfNeeded();
    await page.screenshot({ path: testInfo.outputPath("vero-account-oltre-le-barre-scuro.png") });
    await page.emulateMedia({ colorScheme: "light" });
    await page.screenshot({ path: testInfo.outputPath("vero-account-oltre-le-barre-chiaro.png") });
  });

  test("the row with your name opens the view: Claude with the proxy's commands, Codex and Muse read-only, Muse's subscription over", async ({ page }, testInfo) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.emulateMedia({ colorScheme: "dark" });
    await goToApp(page);
    await openMainChat(page, scene!);

    // The card with your name carries the hottest quota of a plan in use.
    await expect(page.getByTestId("identity-hot-quota")).toHaveText("Claude 92%", { timeout: 20_000 });
    await openProfileMenu(page);
    const tail = page.getByTestId("menu-account-quotas-tail");
    // Four proxy accounts (one off, absent from the hub's pace) plus Codex and Muse.
    await expect(tail).toHaveText("Claude 92% · 6 account", { timeout: 20_000 });
    await expect(tail).toHaveAttribute("data-warn", "true");
    await page.screenshot({ path: testInfo.outputPath("vero-account-e-quote-menu-scuro.png") });
    await page.emulateMedia({ colorScheme: "light" });
    await page.screenshot({ path: testInfo.outputPath("vero-account-e-quote-menu-chiaro.png") });
    await page.emulateMedia({ colorScheme: "dark" });
    await page.getByTestId("menu-account-quotas").click();
    const pane = page.getByTestId(PANE);
    await expect(pane).toBeVisible({ timeout: 20_000 });

    // The one in use first, then by priority; each with its state.
    await expect(pane.getByTestId("account-card")).toHaveCount(4, { timeout: 20_000 });
    await expect(pane.getByTestId("accounts-count")).toHaveText("6");
    await expect(card(page, "prof-d")).toHaveAttribute("data-state", "off");
    // Its last week reading (100%) is from a week already reset: no bar, not an old full one.
    await expect(card(page, "prof-d").getByTestId("account-bar-week")).toHaveAttribute("data-pct", "");
    // What the state alone hides: the pace to the five-hour limit, the model paused, the priority, the week gone.
    await expect(card(page, "prof-a").locator('[data-chip="speed"]')).toHaveText("limite tra circa 1 h 40 min");
    await expect(card(page, "prof-b").locator('[data-note="model-pause"]')).toContainText("In pausa solo per Opus fino a");
    await expect(card(page, "prof-b").getByTestId("account-priority")).toHaveAttribute("data-priority", "1");
    await expect(card(page, "prof-b").getByTestId("account-priority")).toContainText("priorità");
    const mark = card(page, "prof-a").getByTestId("account-bar-week").getByTestId("account-bar-mark");
    await expect(mark).toHaveAttribute("title", /Settimana passata: \d+%. La quota va più veloce del passo./);
    // An off account still says when its windows come back.
    await expect(card(page, "prof-d").getByTestId("account-caption")).toContainText("Escluso dalla rotazione");

    // The decision first: the account in use is past the board's line, with the switch to the next ready one.
    const decide = pane.getByTestId("accounts-decide");
    await expect(decide.getByTestId("accounts-decide-title")).toHaveText("lavoro@example.com è al 92% della settimana");
    await expect(decide).toContainText("Dal 90% la board non avvia card nuove; si azzera");
    await expect(decide.getByTestId("accounts-decide-switch")).toHaveText("Passa a riserva@example.com");
    await expect(decide.getByTestId("accounts-decide-hold")).toHaveText("Ferma il background per 2 h");
    const [decideBox, gridBox] = await Promise.all([decide.boundingBox(), pane.getByTestId("accounts-grid").boundingBox()]);
    expect(decideBox!.y).toBeLessThan(gridBox!.y);
    await expect(pane.getByTestId("account-card").first()).toHaveAttribute("data-account", "prof-a");
    await expect(card(page, "prof-a")).toHaveAttribute("data-state", "in-use");
    await expect(card(page, "prof-a").getByTestId("account-bar-week")).toHaveAttribute("data-pct", "92");
    await expect(card(page, "prof-b")).toHaveAttribute("data-state", "ready");
    await expect(card(page, "prof-c")).toHaveAttribute("data-state", "expired");
    await expect(card(page, "prof-c").getByTestId("account-card-refresh")).toBeVisible();
    await expect(pane).toContainText("si usano dall'alto in giù · Più margine sul ritmo");

    // Codex and Muse: bars, no account command.
    for (const p of ["codex", "muse"]) {
      await expect(metered(page, p).getByTestId("account-bar-week")).toBeVisible();
      await expect(metered(page, p).getByTestId("account-card-more")).toHaveCount(0);
      await expect(metered(page, p).getByTestId("account-card-use")).toHaveCount(0);
    }
    // Codex's subscription is active: the hub's unlock stays.
    await expect(metered(page, "codex").getByTestId("metered-unlock")).toHaveText("Sblocca il freno per 2 ore");
    await expect(metered(page, "codex").getByTestId("metered-subscription")).toHaveCount(0);
    // Muse's subscription expired: the chip and the hub's sentence say so, nothing to unlock.
    await expect(metered(page, "muse")).toHaveAttribute("data-braked", "true");
    await expect(metered(page, "muse").getByTestId("metered-subscription")).toHaveAttribute("data-state", "expired");
    await expect(metered(page, "muse").getByTestId("metered-subscription")).toHaveText("scaduto");
    await expect(metered(page, "muse").getByTestId("metered-caption")).toHaveText(MUSE_SUBSCRIPTION_SAY);
    await expect(metered(page, "muse").getByTestId("metered-unlock")).toHaveCount(0);
    await expect(metered(page, "muse").getByTestId("metered-relock")).toHaveCount(0);
    await expect(pane.getByTestId("api-key-row")).toHaveCount(2);
    await expect(pane.getByTestId("accounts-brake-row")).toHaveCount(4);
    await expect(pane.getByTestId("accounts-brake-row").last()).toContainText("Gratis → Muse → Codex → Claude");
    await expect(pane.getByTestId("accounts-pace")).toContainText("Claude: 92% della quota, 55% della settimana passata");
    await page.screenshot({ path: testInfo.outputPath("vero-account-e-quote-scuro.png") });
    await fullPaneShot(page, testInfo.outputPath("vero-account-e-quote-intera-1440-scuro.png"));
    await page.emulateMedia({ colorScheme: "light" });
    await page.screenshot({ path: testInfo.outputPath("vero-account-e-quote-chiaro.png") });
    await fullPaneShot(page, testInfo.outputPath("vero-account-e-quote-intera-1440-chiaro.png"));
    await page.emulateMedia({ colorScheme: "dark" });

    // The card's use command goes to the proxy, and the card reads back in use; the proxy pins sticky.
    await card(page, "prof-b").getByTestId("account-card-use").click();
    await expect(card(page, "prof-b")).toHaveAttribute("data-state", "in-use", { timeout: 10_000 });
    expect(hub!.posts).toContainEqual({ path: "switch", name: "prof-b" });
    await expect(pane).toContainText("Resta sull'attuale");

    // Priority from the card's menu.
    await card(page, "prof-c").getByTestId("account-card-more").click();
    await page.getByTestId("account-cmd-up").click();
    await expect.poll(() => hub!.posts).toContainEqual({ path: "priority", name: "prof-c", priority: 1 });

    // The account's own cap: written, and the marker drawn from the read-back.
    await card(page, "prof-a").getByTestId("account-card-more").click();
    await page.getByTestId("account-cmd-cap").click();
    await card(page, "prof-a").getByTestId("account-cap-week").fill("95");
    await card(page, "prof-a").getByTestId("account-cap-save").click();
    await expect(card(page, "prof-a").getByTestId("account-cap-editor")).toHaveCount(0);
    expect(hub!.posts).toContainEqual({ path: "account-cap", name: "prof-a", fiveH: null, sevenD: 95 });

    // Codex's brake unlocked for 2 hours on the hub, and put back.
    await metered(page, "codex").getByTestId("metered-unlock").click();
    await expect(metered(page, "codex").getByTestId("metered-relock")).toBeVisible({ timeout: 10_000 });
    expect(hub!.posts).toContainEqual(expect.objectContaining({ path: "override", provider: "codex", hours: 2, by: "topics" }));
    await expect(metered(page, "codex")).toContainText("sbloccato");
    await metered(page, "codex").getByTestId("metered-relock").click();
    await expect(metered(page, "codex").getByTestId("metered-unlock")).toBeVisible({ timeout: 10_000 });

    // The background stop, for everybody, and back.
    await pane.getByTestId("accounts-hold-stop-1").click();
    await expect(pane.getByTestId("accounts-hold")).toHaveAttribute("data-held", "true", { timeout: 10_000 });
    await pane.getByTestId("accounts-hold-release").click();
    await expect(pane.getByTestId("accounts-hold")).toHaveAttribute("data-held", "false", { timeout: 10_000 });
  });

  // Its own test, so its clip is the flow alone: archive, restore, the reserve keys.
  test("an account archived and restored; the reserve keys with the hub's sentence, one off and one on", async ({ page, request }, testInfo) => {
    // The test before switched and capped: this one starts from the fixture's accounts.
    await request.post(`${E2E_BASE}/api/hub/e2e-reset`);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.emulateMedia({ colorScheme: "dark" });
    await goToApp(page);
    await openFromMenu(page);
    const pane = page.getByTestId(PANE);
    await expect(pane.getByTestId("account-card")).toHaveCount(4, { timeout: 20_000 });
    await expect(pane.getByTestId("accounts-archived")).toHaveCount(0);

    // The account in use cannot be archived: its menu has no such command.
    await card(page, "prof-a").getByTestId("account-card-more").click();
    await expect(page.getByTestId("account-cmd-cap")).toBeVisible();
    await expect(page.getByTestId("account-cmd-archive")).toHaveCount(0);
    await page.keyboard.press("Escape");

    // Archiving asks first, then the card goes to «Archiviati», to the hub and not to the proxy.
    await card(page, "prof-c").getByTestId("account-card-more").click();
    await page.getByTestId("account-cmd-archive").click();
    const dialog = page.getByRole("dialog");
    await expect(dialog).toContainText("Archiviare terzo@example.com?");
    await dialog.getByRole("button", { name: "Archivia", exact: true }).click();
    await expect(pane.getByTestId("account-card")).toHaveCount(3, { timeout: 10_000 });
    await expect(card(page, "prof-c")).toHaveCount(0);
    expect(hub!.posts).toContainEqual({ path: "accounts/archive", name: "prof-c" });
    expect(hub!.posts.some((p) => p.path === "remove")).toBe(false);
    await expect(pane.getByTestId("accounts-count")).toHaveText("5");
    const archived = pane.getByTestId("accounts-archived");
    const row = archived.locator('[data-testid="archived-row"][data-id="archive-prof-c"]');
    await expect(archived.getByTestId("archived-row")).toHaveCount(1, { timeout: 10_000 });
    await expect(row).toContainText("terzo@example.com");
    // The hub's why under the label: the other account's email leads (as in the tray), the whole note on hover.
    const note = row.getByTestId("archived-note");
    await expect(note).toHaveText("Il token risponde da lavoro@example.com");
    await expect(note).toHaveAttribute("title", ARCHIVED_NOTE);
    const noteBox = await note.evaluate((el) => ({ height: el.getBoundingClientRect().height, cut: el.scrollWidth > el.clientWidth, below: el.getBoundingClientRect().top >= el.parentElement!.firstElementChild!.getBoundingClientRect().bottom - 0.5 }));
    testInfo.annotations.push({ type: "measure", description: `note ${JSON.stringify(noteBox)}` });
    expect(noteBox).toEqual({ height: 16.5, cut: false, below: true });
    // The restore button is drawn as the commands beside it (the card's use button), and its row is as tall as a key's.
    const look = (el: Element) => { const c = getComputedStyle(el); return { height: el.getBoundingClientRect().height, fontSize: c.fontSize, radius: c.borderTopLeftRadius, border: c.borderTopWidth, weight: c.fontWeight }; };
    const restoreLook = await row.getByTestId("archived-restore").locator("button").evaluate(look);
    const useLook = await card(page, "prof-b").getByTestId("account-card-use").evaluate(look);
    testInfo.annotations.push({ type: "measure", description: `restore ${JSON.stringify(restoreLook)} · use ${JSON.stringify(useLook)}` });
    expect(restoreLook).toEqual(useLook);
    expect(restoreLook).toMatchObject({ height: 26, fontSize: "12px", radius: "6px", border: "1px" });
    // A key row is 34px; the archived row is that plus the note's one line.
    const rowHeights = { archived: (await row.boundingBox())!.height, key: (await pane.getByTestId("api-key-row").first().boundingBox())!.height };
    testInfo.annotations.push({ type: "measure", description: `archived row ${rowHeights.archived}px, key row ${rowHeights.key}px` });
    expect(rowHeights.key).toBe(34);
    expect(rowHeights.archived).toBeLessThanOrEqual(34 + noteBox.height);
    await row.scrollIntoViewIfNeeded();
    await page.screenshot({ path: testInfo.outputPath("vero-account-archiviato.png") });

    // The restore button puts it back: the card returns, the section goes.
    await row.getByTestId("archived-restore").click();
    await expect(card(page, "prof-c")).toBeVisible({ timeout: 10_000 });
    expect(hub!.posts).toContainEqual({ path: "accounts/restore", id: "archive-prof-c" });
    await expect(pane.getByTestId("account-card")).toHaveCount(4);
    await expect(pane.getByTestId("accounts-count")).toHaveText("6");
    await expect(pane.getByTestId("accounts-archived")).toHaveCount(0);

    // The reserve keys: the section's subtitle says what they are for, no sentence repeats it; one switched off and one on.
    await expect(pane.getByTestId("api-keys-say")).toHaveCount(0);
    await pane.getByTestId("api-keys").scrollIntoViewIfNeeded();
    const acme = pane.locator('[data-testid="api-key-row"][data-key="key-acme"]');
    const studio = pane.locator('[data-testid="api-key-row"][data-key="key-studio"]');
    await expect(acme).toHaveAttribute("data-disabled", "false");
    await acme.getByTestId("api-key-switch").click();
    await expect(acme).toHaveAttribute("data-disabled", "true", { timeout: 10_000 });
    expect(hub!.posts).toContainEqual({ path: "api-profiles", name: "key-acme", disabled: true });
    await studio.getByTestId("api-key-switch").click();
    await expect(studio).toHaveAttribute("data-disabled", "false", { timeout: 10_000 });
    expect(hub!.posts).toContainEqual({ path: "api-profiles", name: "key-studio", disabled: false });
    await page.screenshot({ path: testInfo.outputPath("vero-account-chiavi-di-riserva.png") });
  });

  // The design system's visual proof (openspec/changes/accounts-and-credits): the view
  // from the fixture's state at its four widths, 900 px high, the top of the pane.
  test("the view at 375, 768, 1440 and 3440 px", async ({ page, request }, testInfo) => {
    await request.post(`${E2E_BASE}/api/hub/e2e-reset`);
    await page.emulateMedia({ colorScheme: "dark" });
    await page.setViewportSize({ width: 1440, height: 900 });
    await goToApp(page);
    for (const width of [3440, 1440, 768, 375]) {
      await page.setViewportSize({ width, height: 900 });
      await openByEvent(page);
      const pane = page.getByTestId(PANE);
      await expect(pane.getByTestId("accounts-expiring")).toBeVisible({ timeout: 20_000 });
      await expect(pane.getByTestId("account-card")).toHaveCount(4);
      await pane.evaluate((el) => { el.scrollTop = 0; });
      await page.screenshot({ path: testInfo.outputPath(`accounts-and-credits-${width}.jpg`), type: "jpeg", quality: 70 });
    }
  });

  test("a cap written and read back; the proxy's alerts in Notifications", async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await goToApp(page);
    await openFromMenu(page);
    const pane = page.getByTestId(PANE);
    // The global cap takes any whole percent, as the proxy does: not only the steps of a menu.
    const cap = pane.getByTestId("accounts-rule-usageCap7d");
    await expect(cap).toHaveValue("", { timeout: 20_000 });
    await expect(cap).toHaveAttribute("placeholder", "nessuno");
    await cap.fill("97");
    await cap.press("Enter");
    await expect(cap).toHaveValue("97", { timeout: 10_000 });
    expect(hub!.posts).toContainEqual({ path: "settings", usageCap7d: 97 });
    await cap.fill("90");
    await cap.press("Enter");
    await expect.poll(() => hub!.posts.some((p) => p.path === "settings" && p.usageCap7d === 90)).toBe(true);
    // The cap of every account is the marker of the one with none of its own.
    await expect(card(page, "prof-b").getByTestId("account-bar-week").locator('[title^="Tetto"]')).toHaveAttribute("title", /Tetto 90%/);
    // Every rule says what it does; the strategy in force is explained under its menu.
    await expect(pane.getByTestId("accounts-rules")).toContainText("Serve solo a mostrare gli importi in euro.");
    // The strategy is shared hub state: an earlier test of the file may have switched it to sticky.
    await expect(pane.getByTestId("accounts-rules")).toContainText(/più margine sul ritmo|Mai cambi in anticipo/);
    // The proxy's trials have a place: the session summary that Agents and jobs reads, the tokens in commits.
    await expect(pane.getByTestId("accounts-rule-sessionMonitor")).toHaveAttribute("aria-checked", "true");
    await pane.getByTestId("accounts-rule-commitTokenUsage").click();
    await expect.poll(() => hub!.posts.some((p) => p.path === "settings" && p.commitTokenUsage === true)).toBe(true);
    // The dollar to euro rate is saved as typed, with a comma or a point.
    const rate = pane.getByTestId("accounts-rule-usdEur");
    await rate.fill("0,95");
    await rate.press("Enter");
    await expect.poll(() => hub!.posts.some((p) => p.path === "settings" && p.usdEur === 0.95)).toBe(true);
    // The queue's pause shows with the queue on.
    await expect(pane.getByTestId("accounts-rule-serializeDelayMs")).toHaveCount(0);

    // Every account out: the banner, with when the first frees up.
    hub!.proxy.allExhausted = true;

    await pane.getByTestId("accounts-rule-autoSwitch").click();
    await expect(pane.getByTestId("accounts-rule-autoSwitch")).toHaveAttribute("aria-checked", "false", { timeout: 10_000 });
    await expect(pane.getByTestId("accounts-all-exhausted")).toContainText("Il primo si libera: domani alle 10:00", { timeout: 10_000 });
    hub!.proxy.allExhausted = false;
    expect(hub!.posts).toContainEqual({ path: "settings", autoSwitch: false });

    await openProfileMenu(page);
    await page.getByTestId("topics-menu-notifications").click();
    const alerts = page.getByTestId("notif-proxy-alerts");
    await expect(alerts).toHaveAttribute("aria-checked", "true", { timeout: 10_000 });
    await alerts.click();
    await expect(alerts).toHaveAttribute("aria-checked", "false", { timeout: 10_000 });
    expect(hub!.posts).toContainEqual({ path: "settings", notifications: false });
  });

  // The phone after the desktop tests: in WebKit on the Windows runner the
  // menu row of the desktop test right after a closed phone context does not
  // open the view (05/11, deterministic there, green alone).
  test("phone, 390 px: one column, nothing wider than the screen", async ({ browser, request }, testInfo) => {
    // The desktop tests switched, removed and capped: the phone starts from the fixture's accounts.
    await request.post(`${E2E_BASE}/api/hub/e2e-reset`);
    const ctx = await browser.newContext({
      baseURL: E2E_BASE, viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, colorScheme: "dark", locale: "it-IT",
      recordVideo: { dir: testInfo.outputPath("phone-video"), size: { width: 390, height: 844 } },
    });
    const page = await ctx.newPage();
    try {
      await page.goto("/");
      await expect(page.getByTestId("mobile-chrome-bar")).toBeVisible({ timeout: 30_000 });
      // The profile door carries the hottest quota, as the desktop card does:
      // the figure alone in the chip, the window and the account in its name.
      const door = page.getByTestId("mobile-chrome-profile");
      const chip = door.getByTestId("mobile-chrome-hot-quota");
      await expect(chip).toHaveText("92%", { timeout: 20_000 });
      await expect(door).toHaveAttribute("aria-label", /Quota più calda: Claude lavoro@example\.com, settimana 92%$/);
      const [doorBox, chipBox] = await Promise.all([door.boundingBox(), chip.boundingBox()]);
      expect(chipBox!.x).toBeGreaterThanOrEqual(doorBox!.x);
      expect(chipBox!.x + chipBox!.width).toBeLessThanOrEqual(doorBox!.x + doorBox!.width);
      // The menu with your name, the row and its tail, on the phone.
      await openProfileMenu(page);
      await expect(page.getByTestId("menu-account-quotas-tail")).toHaveText("Claude 92% · 6 account", { timeout: 20_000 });
      await page.screenshot({ path: testInfo.outputPath("vero-account-e-quote-telefono-menu.png") });
      await page.keyboard.press("Escape");
      await openByEvent(page);
      const pane = page.getByTestId(PANE);
      await expect(pane.getByTestId("account-card")).toHaveCount(4, { timeout: 20_000 });
      await expect(pane.getByTestId("metered-card")).toHaveCount(2);
      await expect(pane.getByTestId("accounts-decide")).toBeVisible();
      // The credit band and the credit's end fit the phone's width.
      await expect(pane.getByTestId("accounts-expiring")).toContainText("Credito API in scadenza entro 7 giorni: 1");
      for (const id of ["accounts-expiring", "account-api"]) {
        const fits = await pane.getByTestId(id).first().evaluate((el) => el.scrollWidth <= el.clientWidth);
        expect(fits, `${id} wider than its box`).toBe(true);
      }
      const widths = await page.evaluate(() => ({
        doc: document.documentElement.scrollWidth,
        pane: document.querySelector<HTMLElement>('[data-testid="accounts-pane"]')!.scrollWidth,
      }));
      expect(widths.doc).toBeLessThanOrEqual(390);
      expect(widths.pane).toBeLessThanOrEqual(390);
      // One column: the second card sits under the first.
      const [a, b] = await Promise.all([pane.getByTestId("account-card").nth(0).boundingBox(), pane.getByTestId("account-card").nth(1).boundingBox()]);
      expect(b!.y).toBeGreaterThan(a!.y + a!.height - 1);
      // The decision wraps under its text: nothing overflows its box.
      const decide = await pane.getByTestId("accounts-decide").evaluate((el) => el.scrollWidth <= el.clientWidth);
      expect(decide).toBe(true);
      await page.screenshot({ path: testInfo.outputPath("vero-account-e-quote-telefono.png") });
      await fullPaneShot(page, testInfo.outputPath("vero-account-e-quote-intera-390-scuro.png"));
      // On the phone the restore button grows with the commands beside it (36px).
      await card(page, "prof-c").getByTestId("account-card-more").click();
      await page.getByTestId("account-cmd-archive").click();
      await page.getByRole("dialog").getByRole("button", { name: "Archivia", exact: true }).click();
      const row = pane.locator('[data-testid="archived-row"][data-id="archive-prof-c"]');
      await expect(row).toBeVisible({ timeout: 10_000 });
      const height = (el: Element) => el.getBoundingClientRect().height;
      const phone = {
        restore: await row.getByTestId("archived-restore").locator("button").evaluate(height),
        use: await card(page, "prof-b").getByTestId("account-card-use").evaluate(height),
        row: await row.evaluate(height),
        key: await pane.getByTestId("api-key-row").first().evaluate(height),
      };
      testInfo.annotations.push({ type: "measure", description: `390: ${JSON.stringify(phone)}` });
      // The row keeps at least the list's 52px (it carries the label, the date and the note's line), and the note stays one line.
      expect(phone).toMatchObject({ restore: 36, use: 36 });
      expect(phone.row).toBeGreaterThanOrEqual(52);
      await expect(row.getByTestId("archived-note")).toHaveAttribute("title", ARCHIVED_NOTE);
      await expect(row.getByTestId("archived-note")).toHaveText("Il token risponde da lavoro@example.com");
      // The short line is the fact itself: on a narrow screen it wraps, it is never cut.
      expect(await row.getByTestId("archived-note").evaluate((el) => el.scrollWidth > el.clientWidth || getComputedStyle(el).textOverflow === "ellipsis")).toBe(false);
      await row.scrollIntoViewIfNeeded();
      await page.screenshot({ path: testInfo.outputPath("vero-account-archiviato-telefono.png") });
      await row.getByTestId("archived-restore").locator("button").click();
      await expect(card(page, "prof-c")).toBeVisible({ timeout: 10_000 });
    } finally {
      await ctx.close();
    }
  });

  test("hub gone: the bars stay under the band; after a reload no row, no quota on the card", async ({ page, request }, testInfo) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await goToApp(page);
    await openMainChat(page, scene!);
    await openFromMenu(page);
    const pane = page.getByTestId(PANE);
    await expect(metered(page, "codex").getByTestId("account-bar-week")).toHaveAttribute("data-pct", "28", { timeout: 20_000 });
    await hub!.close();
    hub = null;
    await waitForHubDown(request);
    await expect(pane.getByTestId("accounts-hub-down")).toBeVisible({ timeout: 30_000 });
    await expect(pane.getByTestId("accounts-hub-down")).toContainText("Hub muto: barre ferme alla lettura delle");
    await expect(metered(page, "codex").getByTestId("account-bar-week")).toHaveAttribute("data-pct", "28");
    await page.screenshot({ path: testInfo.outputPath("vero-account-e-quote-hub-fermo.png") });

    await page.reload();
    await expect(page.getByTestId("identity-me-profile")).toBeVisible({ timeout: 30_000 });
    await expect(page.getByTestId("identity-hot-quota")).toHaveCount(0);
    await openProfileMenu(page);
    await expect(page.getByTestId("menu-account-quotas")).toHaveCount(0);
  });
});
