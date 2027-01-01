/**
 * CONSUMI IN THE DASHBOARD (hub-smistamento, HUBBR-12; USAGE-40).
 *
 * «Consumi» opens the Dashboard from Settings › Models and accounts, and from
 * the palette, with or without the hub. With the hub it is the Usage page: the project past its cap first, with «Alza a N%» written to
 * the hub and read back, then what is left, who uses it and the pace (their own
 * spec is `usage-page.spec.ts`). This one holds the closed technical details
 * to what the page showed before: tokens, input, output and requests, the
 * tokens of each day per model, folders and branches, Muse per folder, where
 * each request's folder comes from, the usage per project and per person, the
 * yield of the plans, the board's work, the window narrowed to a folder and
 * exported as CSV. The cap is on the Claude week, as the hub's brake reads it:
 * studio-x at 25% of Claude on a 25% cap is past it. Without the hub, after a
 * reload, the Dashboard is the board's numbers with the usage per project, and
 * nothing of the hub.
 *
 * The hub is a fake (helpers/fake-hub.ts) on the port the test server reads;
 * it also answers for the Claude proxy, raw rows included, which the Topics
 * server sums (`/api/hub-usage`). The real :3360 and :3335 are never touched,
 * and the names are placeholders.
 *
 * Mutation: with the raise sent to the proxy instead of the hub, the post
 * never reaches `project-settings`.
 *
 * The shots are taken in the mockups' workspace (helpers/shot-scene.ts):
 * acme-web and studio-x with their chats in the sidebar, a chat with messages.
 *
 * Video on: the recording is the proof.
 *
 * @covers HUBBR-12
 * @covers USAGE-40
 */
import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { hermetic } from "./fixtures/hermetic";
import { showPhoneBar } from "./helpers/phone-column";
import { resetPaneStore } from "./helpers/api-fixtures";
import { openMainChat, openSceneInSidebar, seedScene, type Scene } from "./helpers/shot-scene";
import { goToApp } from "./helpers";
import { openSystemPart } from "./helpers/open-perf-panel";
import { openSettingsFromMenu } from "./helpers/user-menu";
import { startFakeHub, type FakeHub } from "./helpers/fake-hub";
import { E2E_BASE, canonicalTmpRoot } from "./helpers/test-server";
import { VIDEO_ON } from "./video-evidence";
import { quotaUseAnswer } from "./helpers/quota-use-answer";
import { stubQuotaRate } from "./helpers/quota-rate";
import { recordVideoIfAllowed } from "./helpers/recording";

hermetic(test);

/** The page's reading, with placeholder names: this spec is about what comes from the hub. */
const stubReadings = async (page: Page) => {
  await stubQuotaRate(page);
  await page.route("**/api/usage/quota?*", (route) => route.fulfill({ json: quotaUseAnswer(Number(new URL(route.request().url()).searchParams.get("days"))) }));
};
/** The closed part of the page, and one of its rows. */
async function openDetail(page: Page, id: string): Promise<void> {
  const toggle = page.getByTestId("usage-details-toggle");
  if ((await toggle.getAttribute("aria-expanded")) !== "true") await toggle.click();
  const row = page.getByTestId(`usage-detail-${id}`);
  if ((await row.getAttribute("aria-expanded")) !== "true") await row.click();
}

async function choosePeriod(page: Page, label: string): Promise<void> {
  await page.getByTestId("usage-period").click();
  await page.getByRole("option", { name: label, exact: true }).click();
}

test.beforeEach(({ page }) => stubReadings(page));
test.use({ video: VIDEO_ON });
test.describe.configure({ mode: "serial", timeout: 150_000 });

const PANE = "dashboard-pane";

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

async function openDashboard(page: Page): Promise<void> {
  await expect.poll(() => page.evaluate(() => {
    window.dispatchEvent(new CustomEvent("topics:open-utility", { detail: { type: "dashboard" } }));
    return document.querySelector('[data-testid="dashboard-pane"]') !== null;
  }), { timeout: 20_000 }).toBe(true);
}

test.describe("consumi in the dashboard", () => {
  let hub: FakeHub | null = null;
  let scene: Scene | null = null;

  test.beforeAll(async ({ request }) => {
    scene = await seedScene(request, `${canonicalTmpRoot()}/e2e-dashboard-consumi-${Date.now().toString(36)}`);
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

  test("phone, 390 px: one column, nothing wider than the screen", async ({ browser }, testInfo) => {
    const ctx = await browser.newContext({
      baseURL: E2E_BASE, viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, colorScheme: "dark", locale: "it-IT",
      ...recordVideoIfAllowed({ dir: testInfo.outputPath("phone-video"), size: { width: 390, height: 844 } }),
    });
    const page = await ctx.newPage();
    await stubReadings(page);
    try {
      await page.goto("/");
      await showPhoneBar(page);
      await openDashboard(page);
      const pane = page.getByTestId(PANE);
      await expect(pane.getByTestId("hub-usage-section")).toBeVisible({ timeout: 20_000 });
      await expect(pane.getByTestId("hub-usage-decide")).toBeVisible({ timeout: 20_000 });
      await expect(pane.getByTestId("usage-row").first()).toBeVisible({ timeout: 20_000 });
      const widths = await page.evaluate(() => ({
        doc: document.documentElement.scrollWidth,
        pane: document.querySelector<HTMLElement>('[data-testid="dashboard-pane"]')!.scrollWidth,
      }));
      expect(widths.doc).toBeLessThanOrEqual(390);
      expect(widths.pane).toBeLessThanOrEqual(390);
      // The details open in the same column, and stay in it.
      for (const id of ["tokens", "folders", "projects", "yield", "board"]) await openDetail(page, id);
      expect(await page.evaluate(() => document.querySelector<HTMLElement>('[data-testid="dashboard-pane"]')!.scrollWidth)).toBeLessThanOrEqual(390);
      await pane.evaluate((el) => el.scrollTo(0, 0));
      await page.screenshot({ path: testInfo.outputPath("vero-consumi-in-dashboard-telefono.png") });
    } finally {
      await ctx.close();
    }
  });

  test("Settings, Models and accounts, opens Consumi: the hub's numbers as a share of the week, the cap raised on the hub", async ({ page }, testInfo) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.emulateMedia({ colorScheme: "dark" });
    await goToApp(page);
    await openMainChat(page, scene!);

    // The usage per project is not a part of System.
    await expect((await openSystemPart(page, "processes")).getByTestId("settings-open-processes")).toBeVisible();
    await expect(page.getByTestId("menu-usage-projects")).toHaveCount(0);
    await page.reload();

    await openSettingsFromMenu(page, "agents");
    await page.getByTestId("settings-open-dashboard").click();
    const pane = page.getByTestId(PANE);
    const section = pane.getByTestId("hub-usage-section");
    await expect(section).toBeVisible({ timeout: 20_000 });
    await expect(section.locator("h1")).toHaveText("Consumi");
    await expect(page.getByTestId("hub-usage-live")).toHaveAttribute("data-live", "true", { timeout: 20_000 });

    // The decision first: the project past the cap you set, with the raise.
    const decide = pane.getByTestId("hub-usage-decide");
    await expect(decide).toContainText("studio-x è in pausa: ha usato tutto il 25% che gli avevi lasciato", { timeout: 20_000 });
    await expect(decide.getByTestId("hub-usage-raise")).toHaveText("Alza a 35%");

    // The cap and the list are counted on two different weeks: the row says which one the cap is on.
    const studio = pane.locator('[data-testid="usage-row"][data-key="studio-x"]');
    await expect(studio).toContainText("In pausa: tetto 25% di tutti gli account insieme");
    await studio.click();
    await expect(pane.getByTestId("usage-facts")).toContainText("Tetto 25% di tutti gli account insieme: raggiunto");
    await studio.click();
    await expect(pane).not.toContainText(/[€$]/);
    // The rest is closed until asked.
    await expect(pane.getByTestId("hub-usage-saving")).toHaveCount(0);
    await expect(pane.getByTestId("hub-usage-board")).toHaveCount(0);

    await page.screenshot({ path: testInfo.outputPath("vero-consumi-in-dashboard-scuro.png") });
    await page.emulateMedia({ colorScheme: "light" });
    await page.screenshot({ path: testInfo.outputPath("vero-consumi-in-dashboard-chiaro.png") });
    await page.emulateMedia({ colorScheme: "dark" });

    // Refused for want of the person: the view says what to do, and the hub hears nothing.
    await page.route("**/api/hub/project-settings", (route) => route.fulfill({ status: 403, json: { code: "person_only" } }), { times: 1 });
    await decide.getByTestId("hub-usage-raise").click();
    await expect(pane.getByTestId("hub-usage-failure")).toContainText("Serve la tua firma");
    expect(hub!.posts.filter((p) => p.path === "project-settings")).toEqual([]);

    // The raise goes to the hub, and the view reads the new cap back.
    await decide.getByTestId("hub-usage-raise").click();
    await expect.poll(() => hub!.posts).toContainEqual({ path: "project-settings", name: "studio-x", budgetPct: 35 });
    await expect(pane.getByTestId("hub-usage-decide")).toHaveCount(0, { timeout: 10_000 });
    await expect(studio).not.toContainText("In pausa");
    await studio.click();
    await expect(pane.getByTestId("usage-facts")).toContainText("Tetto 35% di tutti gli account insieme: non raggiunto");

    // The saving is Claude's only; Muse is what it took off Claude.
    await openDetail(page, "yield");
    const saving = pane.getByTestId("hub-usage-saving");
    await expect(saving).toContainText("Abbonamenti Claude");
    await expect(saving).toContainText("10,5M token tolti a Claude");
    await expect(saving).not.toContainText(/Codex|ChatGPT/);
    // The board's work with its chart, the usage per project and per person.
    await openDetail(page, "board");
    await expect(pane.getByTestId("hub-usage-board")).toBeVisible();
    await expect(pane.getByTestId("dashboard-chart")).toBeVisible();
    await openDetail(page, "projects");
    await expect(pane.getByTestId("project-usage-panel")).toBeVisible({ timeout: 20_000 });
    await openDetail(page, "people");
    await expect(pane.getByTestId("dashboard-people-usage")).toBeVisible({ timeout: 20_000 });

    // Today: the same page on today's window, the details too.
    const asked = page.waitForRequest((r) => r.url().includes("/api/hub-usage?days=1"));
    await choosePeriod(page, "Oggi");
    await asked;
    await expect(pane.getByTestId("usage-period")).toHaveText("Oggi");
  });

  test("the technical details: a folder, a model, an account; the CSV; Muse per folder; where each folder comes from", async ({ page }, testInfo) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.emulateMedia({ colorScheme: "dark" });
    await goToApp(page);
    await openDashboard(page);
    const pane = page.getByTestId(PANE);
    await expect(pane.getByTestId("hub-usage-section")).toBeVisible({ timeout: 20_000 });

    for (const id of ["tokens", "models", "folders", "muse", "origin", "yield"]) await openDetail(page, id);
    // Input, output and requests of the week: 28 rows of acme-web and 4 more.
    await expect(pane.getByTestId("hub-usage-split-requests")).toHaveText(/^Richieste\s*32$/, { timeout: 20_000 });
    await expect(pane.getByTestId("hub-usage-split-input")).toContainText(/\d/);
    await expect(pane.getByTestId("hub-usage-split-output")).toContainText(/\dM/);
    // Each day's tokens on hover: no estimated share beside the read one above.
    await expect(pane.getByTestId("hub-usage-bucket")).toHaveCount(7);
    await expect(pane.getByTestId("hub-usage-bucket").last().locator("title")).toHaveText(/: [\d,]+M token$/);

    // Per folder and branch: acme-web, studio-x and the empty folder; studio-x opens on its two branches.
    await expect(pane.getByTestId("hub-usage-repo-row")).toHaveCount(3);
    await expect(pane.locator('[data-testid="hub-usage-repo-row"][data-repo=""]')).toContainText("(senza cartella)");
    await pane.locator('[data-testid="hub-usage-repo-row"][data-repo="studio-x"]').click();
    await expect(pane.getByTestId("hub-usage-branch-row")).toHaveCount(2);
    await expect(pane.locator('[data-testid="hub-usage-branch-row"][data-branch="feat/conti"]')).toBeVisible();

    // Muse per folder: six rows, and the seventh behind the row that opens the rest.
    await expect(pane.getByTestId("hub-usage-muse-row")).toHaveCount(6);
    await expect(pane.getByTestId("hub-usage-muse-row").first()).toContainText("41,5%");
    await pane.getByTestId("hub-usage-muse-rest").click();
    await expect(pane.getByTestId("hub-usage-muse-row")).toHaveCount(7);

    // How the proxy put its requests in folders: the period, what it could not place, the source per folder.
    await expect(pane.getByTestId("hub-usage-proxy-summary")).toContainText("14.569 richieste da");
    await expect(pane.getByTestId("hub-usage-proxy-summary")).toContainText("27 sessioni senza cartella · 3 richieste senza cartella");
    await expect(pane.locator('[data-testid="hub-usage-proxy-row"][data-source="logs"]')).toContainText("dai log di sessione");

    // The plans paying for themselves, day by day.
    await expect(pane.getByTestId("hub-usage-saving-curve")).toContainText("valore usato");
    await pane.getByTestId("hub-usage-saving").scrollIntoViewIfNeeded();
    await page.screenshot({ path: testInfo.outputPath("vero-consumi-dettaglio-scuro.png"), fullPage: true });

    // Narrowed to the studio-x folder: two requests, one model, one folder; the CSV carries the same rows.
    await pane.getByTestId("hub-usage-filter-repo").click();
    await page.getByRole("option", { name: "studio-x", exact: true }).click();
    await expect(pane.getByTestId("hub-usage-split-requests")).toHaveText(/^Richieste\s*2$/, { timeout: 20_000 });
    await expect(pane.getByTestId("hub-usage-repo-row")).toHaveCount(1);
    await expect(pane.getByTestId("hub-usage-filter-repo")).toContainText("studio-x");
    const [download] = await Promise.all([page.waitForEvent("download"), pane.getByTestId("hub-usage-csv").click()]);
    expect(download.suggestedFilename()).toMatch(/^consumi-\d{4}-\d{2}-\d{2}\.csv$/);
    // `saveAs`, not `path()`: the browser may run on another machine.
    const csvFile = testInfo.outputPath("consumi.csv");
    await download.saveAs(csvFile);
    const csv = (await import("node:fs")).readFileSync(csvFile, "utf8").split("\n");
    expect(csv[0]).toBe("timestamp,repo,branch,model,account,input_tokens,output_tokens");
    expect(csv).toHaveLength(3);
    expect(csv.slice(1).every((l) => l.includes('"/w/studio-x"'))).toBe(true);

    // Narrowed to a model the folder does not have: nothing to export, said so.
    await pane.getByTestId("hub-usage-filter-model").click();
    await page.getByRole("option", { name: "Opus 5.5", exact: true }).click();
    await expect(pane.getByTestId("hub-usage-split-requests")).toHaveText(/^Richieste\s*0$/, { timeout: 20_000 });
    await pane.getByTestId("hub-usage-csv").click();
    await expect(pane.getByTestId("hub-usage-csv-note")).toHaveText("Niente da esportare");
    await page.screenshot({ path: testInfo.outputPath("vero-consumi-filtrato-scuro.png") });
  });

  test("hub down, proxy alive: another window and its CSV are still read", async ({ page, request }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await goToApp(page);
    await openDashboard(page);
    const pane = page.getByTestId(PANE);
    await openDetail(page, "tokens");
    await expect(pane.getByTestId("hub-usage-split-requests")).toHaveText(/^Richieste\s*32$/, { timeout: 20_000 });
    hub!.proxyOnly = true;
    try {
      await waitForHubDown(request);
      await expect(pane.getByTestId("hub-usage-section")).toBeVisible();
      await choosePeriod(page, "Oggi");
      await expect(pane.getByTestId("hub-usage-split-requests")).not.toHaveText(/^Richieste\s*32$/, { timeout: 20_000 });
      await expect(pane.getByTestId("hub-usage-split-requests")).toHaveText(/^Richieste\s*[1-9]\d*$/);
      const [download] = await Promise.all([page.waitForEvent("download"), pane.getByTestId("hub-usage-csv").click()]);
      expect(download.suggestedFilename()).toMatch(/^consumi-.*\.csv$/);
      await page.screenshot({ path: test.info().outputPath("consumi-hub-fermo.png") });
    } finally {
      hub!.proxyOnly = false;
      await waitForHub(request);
    }
  });

  test("hub gone, after a reload: the board's numbers and the usage per project, nothing of the hub", async ({ page, request }) => {
    const errors: string[] = [];
    // WebKit raises «ResizeObserver loop completed with undelivered notifications» as an
    // uncaught error: a layout notice of the engine, not an exception of the app.
    page.on("pageerror", (e) => { if (!e.message.startsWith("ResizeObserver loop")) errors.push(e.message); });
    await page.setViewportSize({ width: 1440, height: 900 });
    await hub!.close();
    hub = null;
    await waitForHubDown(request);
    await goToApp(page);
    // The palette offers Consumi without the hub too.
    await page.keyboard.press("ControlOrMeta+k");
    const search = page.getByTestId("command-palette").getByTestId("browser-new-tab-input");
    await expect(search).toBeVisible({ timeout: 5_000 });
    await search.fill("Consumi");
    await page.locator('[data-testid="new-tab-row"][data-kind="action"][data-value="usage"]').click();
    const pane = page.getByTestId(PANE);
    await expect(pane.getByTestId("kpi-card-grid")).toBeVisible({ timeout: 20_000 });
    await expect(pane.getByTestId("dashboard-project-usage")).toContainText("Consumo per progetto");
    await expect(pane.getByTestId("hub-usage-section")).toHaveCount(0);
    expect(errors).toEqual([]);
  });
});
