/**
 * Reading, not read, empty: three different things on «Now», the automations,
 * Consumi and your profile. The read is held, then refused with a 500, then
 * answered; «nothing» may be on screen only in the last case.
 *
 * Consumi and the accounts run on the fake hub (helpers/fake-hub.ts), where the
 * contrast of the texts that were under 4.5 is measured by axe, light and dark.
 *
 * Mutation: with `Box` (Agents/NowView.tsx) drawing `empty` whatever its
 * source, the first test is red at «nothing waits for you».
 *
 * @covers PANELOAD-09
 * @covers PANELOAD-10
 * @covers PROFILE-08
 * @covers CONTRAST-02
 */
import { expect, type APIRequestContext, type Locator, type Page } from "@playwright/test";
import { mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "./fixtures/layout.fixture";
import { hermetic } from "./fixtures/hermetic";
import { goToApp } from "./helpers";
import { openAgentsPlace } from "./helpers/agents-door";
import { resetPaneStore } from "./helpers/api-fixtures";
import { startFakeHub, type FakeHub } from "./helpers/fake-hub";
import { stubQuotaRate } from "./helpers/quota-rate";
import { E2E_BASE } from "./helpers/test-server";
import { VIDEO_ON } from "./video-evidence";

hermetic(test);
test.use({ video: VIDEO_ON });
test.describe.configure({ mode: "serial", timeout: 150_000 });

// Uploaded by the CI as `visual-proof-shots-<shard>`.
const SHOTS = "test-results/visual-proof";
const AXE_PATH = resolve(__dirname, "../../node_modules/axe-core/axe.min.js");
const WIDTHS = [375, 390, 768, 900, 1440, 3440];
const FRESH = /^aggiornato (ora|\d+[smhg] fa)$/;

type Mode = "hold" | "fail" | "answer";

/** One read, held, refused or answered as the test says; a held one is let go when the mode changes. */
async function gate(page: Page, path: string, body: unknown) {
  let mode: Mode = "hold";
  let release: () => void = () => {};
  let held = new Promise<void>((r) => { release = r; });
  await page.route((url) => url.pathname === path, async (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    if (mode === "hold") await held;
    const failed = mode === "fail";
    await route.fulfill({ status: failed ? 500 : 200, contentType: "application/json", body: JSON.stringify(failed ? { error: "database is locked" } : body) }).catch(() => {});
  });
  return (next: Mode) => { mode = next; release(); if (next === "hold") held = new Promise<void>((r) => { release = r; }); };
}

/** What sticks out of its card, or of the view, by name and px: `scrollWidth` alone passes when the view clips. */
const sticksOut = (view: Locator) => view.evaluate((root) => {
  const clipped = (n: Element) => {
    for (let p = n.parentElement; p && p !== root; p = p.parentElement) if (getComputedStyle(p).overflowX !== "visible") return true;
    return false;
  };
  const right = (n: Element) => Math.round(n.getBoundingClientRect().right);
  return [...root.querySelectorAll("button, span, p, b")].flatMap((n) => {
    const card = n.closest("section");
    const edge = right(card && root.contains(card) ? card : root);
    return right(n) > edge + 1 && !clipped(n) ? [`«${(n.textContent ?? "").slice(0, 40)}» ${right(n) - edge}px out`] : [];
  });
});

/** `at`: the box the picture is about, brought into the frame when it is further down the page. */
async function shoot(page: Page, name: string, view: Locator, at?: Locator) {
  for (const width of WIDTHS) {
    await page.setViewportSize({ width, height: 900 });
    await expect(view).toBeVisible({ timeout: 20_000 });
    await expect.poll(() => view.evaluate((el) => el.scrollWidth <= el.clientWidth + 1), { message: `${name} overflows at ${width}` }).toBe(true);
    await expect.poll(() => sticksOut(view), { message: `${name}, cut at ${width}` }).toEqual([]);
    await at?.evaluate((el) => el.scrollIntoView({ block: "center" }));
    for (const colorScheme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme });
      await page.screenshot({ path: `${SHOTS}/${name}-${width}${colorScheme === "dark" ? "-dark" : ""}.png` });
    }
    await page.emulateMedia({ colorScheme: "light" });
  }
  await page.setViewportSize({ width: 1440, height: 900 });
}

async function contrast(page: Page, selectors: string[]) {
  await page.addScriptTag({ path: AXE_PATH });
  for (const colorScheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme });
    await expect.poll(() => page.evaluate(() => document.documentElement.classList.contains("dark"))).toBe(colorScheme === "dark");
    const low = () => page.evaluate(async (include) => {
      const run = (window as unknown as { axe: { run: (c: unknown, o: unknown) => Promise<{ violations: Array<{ nodes: Array<{ html: string; failureSummary: string }> }> }> } }).axe.run;
      return (await run({ include: include.map((s) => [s]) }, { runOnly: ["color-contrast"] })).violations.flatMap((v) => v.nodes.map((n) => `${n.html.slice(0, 120)} ${n.failureSummary}`));
    }, selectors);
    // The colours cross-fade when the theme changes.
    await expect.poll(low, { message: `contrast, ${colorScheme}`, timeout: 10_000 }).toEqual([]);
  }
  await page.emulateMedia({ colorScheme: "light" });
}

async function waitForHub(request: APIRequestContext) {
  await expect.poll(async () => {
    const snap = (await (await request.get(`${E2E_BASE}/api/hub-live`)).json()) as Record<string, { data?: unknown[] }>;
    return Array.isArray(snap.pace?.data) ? snap.pace.data.length : -1;
  }, { timeout: 30_000, message: "the live reader never read the fake hub" }).toBe(3);
}

async function openUtility(page: Page, type: string, pane: string) {
  await expect.poll(() => page.evaluate(([t, id]) => {
    window.dispatchEvent(new CustomEvent("topics:open-utility", { detail: { type: t } }));
    return document.querySelector(`[data-testid="${id}"]`) !== null;
  }, [type, pane]), { timeout: 20_000 }).toBe(true);
}

test.beforeAll(() => { mkdirSync(SHOTS, { recursive: true }); });
test.beforeEach(async ({ page }) => {
  await resetPaneStore(page.request, []);
  await page.setViewportSize({ width: 1440, height: 900 });
});
test.afterEach(async ({ page }) => { await page.unrouteAll({ behavior: "ignoreErrors" }); });

test("«Now» and the automations: a slow read, a refused one, then nothing for real", async ({ page }) => {
  const jobs = await gate(page, "/api/scheduled-jobs", { jobs: [], startsPaused: false });
  await goToApp(page);
  const pane = await openAgentsPlace(page, "now");
  const waits = pane.getByTestId("now-waits");
  await expect(waits).toHaveAttribute("data-read", "reading");
  await expect(waits).toContainText("Lettura in corso");
  await expect(pane.getByTestId("agents-now")).not.toContainText(/Niente aspetta te|Nessuno sta lavorando/);
  await shoot(page, "read-now-reading", pane.getByTestId("agents-now"));

  jobs("fail");
  await expect(waits).toHaveAttribute("data-read", "failed", { timeout: 20_000 });
  await expect(waits.getByTestId("now-read-again")).toHaveText("Riprova");
  await expect(pane.getByTestId("agents-now")).not.toContainText(/Niente aspetta te|Nessuno sta lavorando/);
  await shoot(page, "read-now-failed", pane.getByTestId("agents-now"));
  await pane.getByTestId("agents-place-automations").click();
  await expect(pane.getByTestId("sj-read-again")).toBeVisible({ timeout: 20_000 });
  await expect(pane.getByTestId("automations-none")).toHaveCount(0);
  await shoot(page, "read-automations-failed", pane.getByTestId("automations-pane"));

  jobs("answer");
  await pane.getByTestId("sj-read-again").click();
  await expect(pane.getByTestId("automations-none")).toBeVisible({ timeout: 20_000 });
  await expect(pane.getByTestId("sj-failing")).toHaveCount(0);
  await pane.getByTestId("agents-place-now").click();
  await expect(waits).toContainText("Niente aspetta te.", { timeout: 20_000 });
});

test("your profile: why it was not read, and «Riprova» reads it", async ({ page }) => {
  await page.route("**/api/auth/session", (r) => r.fulfill({
    status: 200, contentType: "application/json",
    body: JSON.stringify({ paired: true, as: "loopback", name: "Questo computer", role: "owner", personId: "io" }),
  }));
  await goToApp(page);
  const me = page.getByTestId("identity-me-profile");
  await expect(me).toBeVisible({ timeout: 20_000 });
  await me.click();
  const people = await gate(page, "/api/people", { people: [] });
  people("fail");
  await page.getByTestId("account-identity").click();
  const error = page.getByTestId("self-profile-error");
  await expect(error).toContainText("Motivo: database is locked", { timeout: 20_000 });
  await shoot(page, "read-profile-failed", error);
  people("answer");
  await error.getByTestId("self-profile-again").click();
  await expect(page.getByTestId("self-profile-missing")).toHaveText("Questo profilo non è disponibile.");
});

test.describe("with the hub", () => {
  let hub: FakeHub | null = null;
  test.beforeAll(async ({ request }) => { hub = await startFakeHub(); await waitForHub(request); });
  test.afterAll(async () => { await hub?.close(); });
  test.beforeEach(({ page }) => stubQuotaRate(page));

  test("Consumi: a slow read, a refused one, then the projects", async ({ page }) => {
    const live = await gate(page, "/api/hub/live", { projects: [] });
    await goToApp(page);
    await openUtility(page, "dashboard", "dashboard-pane");
    const section = page.getByTestId("hub-usage-section");
    const projects = section.getByTestId("hub-usage-projects");
    await expect(projects).toHaveAttribute("data-read", "reading", { timeout: 20_000 });
    await expect(section).not.toContainText("Nessun progetto ha consumato");
    // Codex and Muse are there already: the Claude accounts are said to be on their way, not missing.
    await expect(section.getByTestId("hub-usage-metered-row").first()).toBeVisible();
    await expect(section.getByTestId("hub-usage-accounts")).toContainText("Lettura in corso");
    await expect(section.getByTestId("hub-usage-freshness")).toHaveText("Lettura in corso");
    await shoot(page, "read-consumi-reading", section, projects);
    live("fail");
    await expect(projects).toHaveAttribute("data-read", "failed", { timeout: 20_000 });
    await expect(section).not.toContainText("Nessun progetto ha consumato");
    await shoot(page, "read-consumi-failed", section, projects);
    live("answer");
    await projects.getByRole("button", { name: "Riprova" }).click();
    await expect(projects).toContainText("Nessun progetto ha consumato", { timeout: 20_000 });
  });

  test("Consumi and the accounts: one formula for the freshness, and 4.5 in both themes", async ({ page }) => {
    await goToApp(page);
    await openUtility(page, "dashboard", "dashboard-pane");
    await expect(page.getByTestId("hub-usage-freshness")).toHaveText(FRESH, { timeout: 20_000 });
    await expect(page.getByTestId("hub-usage-kpi-saved")).toContainText(/×\d/, { timeout: 20_000 });
    await contrast(page, ['[data-testid="hub-usage-kpis"]', '[data-testid="hub-usage-chart"] button']);
    await shoot(page, "read-consumi", page.getByTestId("hub-usage-section"));
    // The widest row of the page: name, requests, tokens and the source.
    await shoot(page, "read-consumi-proxy", page.getByTestId("hub-usage-section"), page.getByTestId("hub-usage-proxy"));

    await openUtility(page, "accounts", "accounts-pane");
    await expect(page.getByTestId("accounts-updated")).toHaveText(FRESH, { timeout: 20_000 });
    await expect(page.getByTestId("accounts-grid")).toContainText("in uso");
    await contrast(page, ['[data-testid="accounts-grid"]']);
    await shoot(page, "read-accounts", page.getByTestId("accounts-pane"));
    await shoot(page, "read-accounts-hold", page.getByTestId("accounts-pane"), page.getByTestId("accounts-hold"));
  });
});
