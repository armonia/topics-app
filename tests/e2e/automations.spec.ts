/**
 * AUTOMAZIONI (hub-smistamento, HUBBR-14 and HUBBR-15), in the place of the Cron panel.
 *
 * The row above the Board says «3 da sistemare» (two broken, one waiting on
 * you) and opens the whole view: «Decidi tu» oldest first, the Jarvis jobs
 * and Mac read-only (no commands: Topics' own jobs live in their section),
 * GitHub, PC and the workflows folded into the "other areas" block, the
 * calendar tab. The «+» menu offers no Cron panel. Votes, notes and silences
 * reach the hub's feedback log and the detail shows them as read back;
 * «Risolvi tu» reaches the hub's `fix`.
 *
 * The hub is a fake (helpers/fake-hub.ts with `automations`) on the port the
 * test server reads; the real :3360 is never touched, the names are
 * placeholders.
 *
 * Mutation: with the vote drawn from what was clicked instead of the model read back, «Va bene pressed» is red against a hub that refuses it.
 *
 * The shots are taken in the mockups' workspace (helpers/shot-scene.ts):
 * acme-web and studio-x with their chats in the sidebar, a chat with messages.
 *
 * Video on: the recording is the proof. Screenshots of the built surface go to
 * the test's output (`vero-automazioni-vista-*.png`).
 *
 * @covers HUBBR-14
 * @covers HUBBR-15
 */
import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { hermetic } from "./fixtures/hermetic";
import { resetPaneStore } from "./helpers/api-fixtures";
import { openMainChat, openSceneInSidebar, seedScene, type Scene } from "./helpers/shot-scene";
import { goToApp } from "./helpers";
import { startFakeHub, type FakeHub } from "./helpers/fake-hub";
import { E2E_BASE, canonicalTmpRoot } from "./helpers/test-server";
import { VIDEO_ON } from "./video-evidence";

hermetic(test);
test.use({ video: VIDEO_ON });
test.describe.configure({ mode: "serial", timeout: 150_000 });

const PANE = "automations-pane";

async function waitForHub(request: APIRequestContext): Promise<void> {
  await expect.poll(async () => {
    const snap = (await (await request.get(`${E2E_BASE}/api/hub-live`)).json()) as Record<string, { data?: { needsYou?: number } }>;
    return snap.automations?.data?.needsYou ?? -1;
  }, { timeout: 30_000, message: "the live reader never read the fake hub" }).toBe(2);
}

const row = (page: Page, key: string) => page.getByTestId(PANE).locator(`[data-testid="automation-row"][data-key="${key}"]`);

test.describe("automations", () => {
  let hub: FakeHub | null = null;
  let scene: Scene | null = null;

  test.beforeAll(async ({ request }) => {
    scene = await seedScene(request, `${canonicalTmpRoot()}/e2e-automations-${Date.now().toString(36)}`);
    hub = await startFakeHub(undefined, { automations: true });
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

  test("the row above the Board opens the view: Decidi tu, Jarvis and Mac read-only, no Cron panel", async ({ page }, testInfo) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.emulateMedia({ colorScheme: "dark" });
    await goToApp(page);
    await openMainChat(page, scene!);

    const sidebarRow = page.getByTestId("sidebar-automations");
    await expect(page.getByTestId("sidebar-automations-tail")).toHaveAttribute("title", "4 da sistemare", { timeout: 20_000 });
    const board = page.getByTestId("sidebar-board-generale");
    // One nav row since LAYOUT-43: Automazioni is the first tile, Board comes after it.
    if (await board.count()) expect((await sidebarRow.boundingBox())!.x).toBeLessThan((await board.boundingBox())!.x);

    // The Cron panel is no longer offered anywhere in the «+» menu.
    await page.getByTestId("pane-add-menu-trigger").first().click();
    await expect(page.getByTestId("pane-add-menu")).toBeVisible();
    await expect(page.getByTestId("pane-add-menu-cron")).toHaveCount(0);
    await page.keyboard.press("Escape");

    await sidebarRow.click();
    const pane = page.getByTestId(PANE);
    await expect(pane).toBeVisible({ timeout: 20_000 });
    await expect(sidebarRow).toHaveAttribute("aria-selected", "true");
    // One Automazioni row in the column, the one above the Board: the open tab adds no second one.
    await expect(page.locator('[role="treeitem"][aria-label="Automazioni"]')).toHaveCount(1);
    await expect(pane.getByTestId("automations-verdict-title")).toHaveText("4 da sistemare, il resto gira.", { timeout: 20_000 });
    await expect(pane.getByTestId("automations-verdict")).toContainText("2 da decidere · 2 rotte · 11 in ordine su 15 · 412 giri oggi");

    // «Decidi tu»: the broken and the one waiting on you, oldest first; the
    // workflow step waiting for an ok is counted apart, under the list.
    const decide = pane.getByTestId("automations-decide-row");
    await expect(decide).toHaveCount(3);
    expect(await decide.evaluateAll((els) => els.map((e) => e.getAttribute("data-key")))).toEqual(["cron:job-week", "launchd:com.example.backup", "cron:job-docs"]);
    await expect(pane.getByTestId("automations-gates")).toContainText("1 passo di un workflow aspetta un ok");
    // The hub's index also holds a broken app of the computer and a task waiting
    // on you, both outside its verdict: the task is no row, the app is one
    // only in «Computer e app», never in «Decidi tu».
    await expect(pane.getByTestId("automations-own").locator('[data-testid="automation-row"][data-key="launchd:com.example.darkroom"]')).toHaveCount(1);
    await expect(row(page, "launchd:com.example.darkroom")).toHaveCount(1);
    await expect(row(page, "cron:task-quote")).toHaveCount(0);
    // An agent is already on the backup (the hub's queue).
    await expect(decide.nth(1).getByTestId("automations-decide-fixing")).toHaveText("Un agente ci sta già lavorando.");

    // Jarvis: the hub's jobs and the health finding on one, all read-only.
    const jarvis = pane.locator('[data-testid="automations-system"][data-system="jarvis"]');
    await jarvis.getByTestId("automation-more").click();
    await expect(jarvis.getByTestId("automation-row")).toHaveCount(8);
    // Mac: read-only too.
    const mac = pane.locator('[data-testid="automations-system"][data-system="mac"]');
    await expect(mac.getByTestId("automation-row")).toHaveCount(3);
    // No row carries a command: nothing here runs, stops or deletes a job of the hub.
    await expect(pane.getByTestId("automation-commands")).toHaveCount(0);
    await expect(row(page, "launchd:com.example.backup").getByTestId("automation-last")).toContainText("exit 1");
    await expect(pane).not.toContainText("Vecchio controllo spento");
    // The systems all in order fold.
    expect(await pane.getByTestId("automations-area").evaluateAll((els) => els.map((e) => e.getAttribute("data-system")))).toEqual(["github", "pc"]);

    // The broken job opened: its status, its runs from the hub, «Risolvi tu».
    await jarvis.getByTestId("automation-row").first().click();
    const detail = page.getByTestId("automation-detail");
    await expect(detail).toHaveAttribute("data-key", "cron:job-docs");
    await expect(detail.getByTestId("automation-status")).toContainText("Fallisce da 2 giri");
    await expect(detail.getByTestId("automation-run-row")).toHaveCount(4, { timeout: 15_000 });
    await expect(detail.getByTestId("automation-run-row").first()).toContainText("cartella non trovata");
    await expect(detail.getByTestId("automation-fix-go")).toBeVisible();
    // Writing to Jarvis carries the title, the key and the reason, as the hub's page did.
    const href = await detail.getByTestId("automation-jarvis").getAttribute("href");
    expect(href).toMatch(/^https:\/\/example\.com\/assistente\/whatsapp\?text=/);
    expect(decodeURIComponent(href!.split("text=")[1])).toContain("(cron:job-docs): Fallisce da 2 giri");
    await jarvis.getByTestId("automation-row").first().scrollIntoViewIfNeeded();
    await pane.evaluate((el) => el.querySelector("section")?.scrollTo(0, 0));
    await page.mouse.move(0, 0);
    await page.screenshot({ path: testInfo.outputPath("vero-automazioni-vista-scuro.png") });
    await page.emulateMedia({ colorScheme: "light" });
    await page.screenshot({ path: testInfo.outputPath("vero-automazioni-vista-chiaro.png") });
    await page.emulateMedia({ colorScheme: "dark" });

    // A system chip: only its rows.
    await pane.getByTestId("automations-chip-mac").click();
    await expect(pane.getByTestId("automations-system")).toHaveCount(1);
    await expect(pane.getByTestId("automations-system")).toHaveAttribute("data-system", "mac");
    await pane.getByTestId("automations-chip-all").click();

    // The calendar: by day, never the prompt.
    await pane.getByTestId("automations-tab-calendar").click();
    const cal = pane.getByTestId("automations-calendar");
    await expect(cal.getByTestId("automations-calendar-item")).toHaveCount(3);
    await expect(cal.getByTestId("automations-calendar-day").first()).toContainText("Oggi");
    await expect(cal).toContainText("Jarvis · WhatsApp");
    await expect(cal).not.toContainText("PROMPT GREZZO");

    // The detail link leads back to the list tab.
    await cal.getByTestId("automations-calendar-toggle").first().click();
    await cal.getByTestId("automations-calendar-open-detail").first().click();
    await expect(pane.getByTestId("automations-tab-list")).toHaveAttribute("aria-selected", "true");
  });

  test("votes, notes, a silence and «Risolvi tu» reach the hub and are read back", async ({ page, request }) => {
    await request.post(`${E2E_BASE}/api/hub/e2e-reset`);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.emulateMedia({ colorScheme: "dark" });
    await goToApp(page);
    await page.getByTestId("sidebar-automations").click();
    const pane = page.getByTestId(PANE);
    await expect(row(page, "cron:job-docs")).toBeVisible({ timeout: 20_000 });
    await row(page, "cron:job-docs").click();
    const detail = page.getByTestId("automation-detail");

    // «Va bene»: the vote of the model read back, the date it was given.
    await detail.getByTestId("automation-vote-ok").click();
    await expect(detail.getByTestId("automation-vote-ok")).toHaveAttribute("aria-pressed", "true", { timeout: 15_000 });
    await expect(row(page, "cron:job-docs").getByTestId("automation-vote")).toHaveAttribute("data-vote", "ok");
    expect(hub!.feedback.at(-1)).toMatchObject({ kind: "vote", key: "cron:job-docs", v: "ok", fp: "fp-cron:job-docs" });

    // «Da cambiare» asks its words before writing.
    await detail.getByTestId("automation-vote-cambia").click();
    await expect(detail.getByTestId("automation-vote-save")).toBeDisabled();
    await detail.getByTestId("automation-vote-text").fill("il percorso delle note è cambiato");
    await detail.getByTestId("automation-vote-save").click();
    await expect(detail.getByTestId("automation-vote-cambia")).toHaveAttribute("aria-pressed", "true", { timeout: 15_000 });
    await expect(detail.getByTestId("automation-vote-ok")).toHaveAttribute("aria-pressed", "false");
    expect(hub!.feedback.at(-1)).toMatchObject({ kind: "vote", v: "cambia", note: "il percorso delle note è cambiato" });

    // A note, listed as the hub reads it.
    await detail.getByTestId("automation-vote-nota").click();
    await detail.getByTestId("automation-vote-text").fill("serve alla ricerca delle schede");
    await detail.getByTestId("automation-vote-text").press("Enter");
    await expect(detail.getByTestId("automation-note")).toContainText("serve alla ricerca delle schede", { timeout: 15_000 });
    await expect(detail.getByTestId("automation-vote-said")).toHaveText("Salvato e riletto dall'hub");

    // A silence for good.
    await detail.getByTestId("automation-vote-muta").click();
    await detail.getByText("sempre").click();
    await detail.getByTestId("automation-vote-text").fill("avvisa già il controllo di salute");
    await detail.getByTestId("automation-vote-save").click();
    await expect(detail.getByTestId("automation-muted")).toHaveText("Non ti avviso più", { timeout: 15_000 });
    expect(hub!.feedback.at(-1)).toMatchObject({ kind: "mute", key: "cron:job-docs", until: null, why: "avvisa già il controllo di salute" });

    // «Risolvi tu»: the hub's fix with the key, and where the outcome lands.
    await detail.getByTestId("automation-fix-go").click();
    await expect(detail.getByTestId("automation-fix-said")).toHaveText("Affidata a un agente: l'esito arriva nella Cronologia della campanella.");
    expect(hub!.posts.filter((p) => p.path === "fix")).toEqual([{ path: "fix", key: "cron:job-docs" }]);

    // A workflow: read-only, its runs with the cost read only when asked.
    await row(page, "workflow:audit-dipendenze").click();
    await expect(detail).toHaveAttribute("data-key", "workflow:audit-dipendenze");
    await expect(detail.getByTestId("automation-votes")).toHaveCount(0);
    await detail.getByTestId("automation-run-cost-ask").first().click();
    await expect(detail.getByTestId("automation-run-cost").first()).toHaveText("2 agenti · 0,42% della settimana");
  });

  test("phone, 390 px: one column, the detail as a sheet, nothing wider than the screen", async ({ browser }, testInfo) => {
    const ctx = await browser.newContext({
      baseURL: E2E_BASE, viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, colorScheme: "dark", locale: "it-IT",
      recordVideo: { dir: testInfo.outputPath("phone-video"), size: { width: 390, height: 844 } },
    });
    const page = await ctx.newPage();
    try {
      await page.goto("/");
      await expect(page.getByTestId("mobile-chrome-bar")).toBeVisible({ timeout: 30_000 });
      await expect.poll(() => page.evaluate(() => {
        window.dispatchEvent(new CustomEvent("topics:open-utility", { detail: { type: "automations" } }));
        return document.querySelector('[data-testid="automations-pane"]') !== null;
      }), { timeout: 20_000 }).toBe(true);
      const pane = page.getByTestId(PANE);
      await expect(pane.getByTestId("automations-decide-row")).toHaveCount(3, { timeout: 20_000 });
      await expect(row(page, "cron:job-docs")).toBeVisible();
      const widths = await page.evaluate(() => ({
        doc: document.documentElement.scrollWidth,
        pane: document.querySelector<HTMLElement>('[data-testid="automations-pane"]')!.scrollWidth,
      }));
      expect(widths.doc).toBeLessThanOrEqual(390);
      expect(widths.pane).toBeLessThanOrEqual(390);
      // The phone header: the pane's glyph, its name, the bell. The bell opens
      // the «Da guardare» sheet, so it carries that sheet's number, the same as
      // the list's bell, never the automations' own count.
      const bell = page.getByTestId("automations-phone-bell");
      await expect(bell).toBeVisible();
      const bellName = await bell.getAttribute("aria-label");
      expect(bellName).not.toBeNull();
      const listBell = page.getByTestId("inbox-button");
      if (await listBell.count()) expect(await listBell.first().getAttribute("aria-label")).toBe(bellName);
      // The button row at the bottom never covers the view: the pane ends where the row begins.
      const paneBox = (await page.getByTestId("automations-pane").boundingBox())!;
      const barBox = (await page.getByTestId("mobile-chrome-bar").boundingBox())!;
      expect(paneBox.y + paneBox.height).toBeLessThanOrEqual(barBox.y + 1);
      await page.screenshot({ path: testInfo.outputPath("vero-automazioni-vista-telefono.png") });
      await bell.click();
      await expect(page.getByTestId("inbox-panel")).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(page.getByTestId("inbox-panel")).toHaveCount(0);
      await pane.getByTestId("automations-decide-row").nth(2).locator("button").first().click();
      const sheet = page.getByTestId("automation-sheet");
      await expect(sheet.getByTestId("automation-detail")).toHaveAttribute("data-key", "cron:job-docs");
      await expect(sheet.getByTestId("automation-fix-go")).toBeVisible();
      await page.screenshot({ path: testInfo.outputPath("vero-automazioni-vista-telefono-dettaglio.png") });
      await sheet.getByTestId("automation-detail-close").click();
      await expect(sheet).toHaveCount(0);
    } finally {
      await ctx.close();
    }
  });
});
