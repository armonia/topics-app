/**
 * THE SETTINGS PAGE (openspec settings, SETPAGE-01/02/04/05).
 *
 * Every choice is made with the real control and read back after a reload: a
 * page that only looks right is the failure this file is for. The hub is faked
 * in one half and absent in the other, because most installations have none.
 *
 * @covers SETPAGE-01, SETPAGE-02, SETPAGE-04, SETPAGE-05
 */
import { resolve } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { hermetic } from "./fixtures/hermetic";
import { goToApp } from "./helpers";
import { startFakeHub, type FakeHub } from "./helpers/fake-hub";
import { VIDEO_ON } from "./video-evidence";

hermetic(test);
test.use({ video: VIDEO_ON });

const json = (body: unknown) => ({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
const DAY = 86_400_000;

async function openSettings(page: Page, place = "appearance") {
  await page.evaluate((hash) => {
    window.location.hash = hash;
    window.dispatchEvent(new CustomEvent("topics:open-utility", { detail: { type: "settings" } }));
  }, `#impostazioni/${place}`);
  await expect(page.getByTestId("settings-pane")).toBeVisible();
}

interface AxeWindow { axe: { run: (root: string) => Promise<{ violations: Array<{ id: string; nodes: Array<{ target: unknown; failureSummary?: string }> }> }> } }

/** What axe finds wrong inside the page, as readable lines. */
async function axeViolations(page: Page): Promise<string[]> {
  if (!(await page.evaluate(() => "axe" in window))) await page.addScriptTag({ path: resolve(__dirname, "../../node_modules/axe-core/axe.min.js") });
  return page.evaluate(async () => {
    const { violations } = await (window as unknown as AxeWindow).axe.run('[data-testid="settings-pane"]');
    return violations.flatMap((v) => v.nodes.slice(0, 3).map((n) => `${v.id}: ${String(n.target)} ${n.failureSummary ?? ""}`.slice(0, 260)));
  });
}

const setting = (page: Page, id: string) => page.locator(`[data-testid="settings-pane"] [data-setting="${id}"]`);

/** The settings travel to the server a second after the choice: the reload has to come after that. */
const saved = (page: Page, holds: string) => page.waitForResponse((r) => r.url().includes("/api/ui-state/settings") && r.request().method() === "PUT" && r.ok() && (r.request().postData() ?? "").includes(holds));

test.describe("the page", () => {
  test("SETPAGE-01: the palette opens it as a tab, and an address leads to its setting, lit", async ({ page }) => {
    await goToApp(page);
    await page.keyboard.press("ControlOrMeta+k");
    await page.getByTestId("command-palette-input").fill("impostazioni");
    await page.getByTestId("palette-settings").click();
    await expect(page.getByTestId("settings-pane")).toHaveAttribute("data-place", "appearance");
    await page.evaluate(() => { window.location.hash = "#impostazioni/sidebar/pinnedClosable"; });
    await expect(page.getByTestId("settings-pane")).toHaveAttribute("data-place", "sidebar");
    await expect(setting(page, "pinnedClosable")).toBeInViewport();
    await expect(setting(page, "pinnedClosable")).toHaveAttribute("data-lit", "true");
    // The light goes out by itself.
    await expect(setting(page, "pinnedClosable")).not.toHaveAttribute("data-lit", "true");
    await page.reload();
    await expect(page.getByTestId("settings-pane")).toHaveAttribute("data-place", "sidebar");
  });

  test("SETPAGE-02: «buio» leads to the theme with the keyboard alone", async ({ page }) => {
    await goToApp(page);
    await openSettings(page, "sidebar");
    await page.getByTestId("settings-nav-sidebar").focus();
    await page.keyboard.press("ControlOrMeta+f");
    await expect(page.getByTestId("settings-search")).toBeFocused();
    await page.keyboard.type("buio");
    await expect(page.getByTestId("settings-hit-theme")).toContainText("buio");
    await page.keyboard.press("Enter");
    await expect(page.getByTestId("settings-pane")).toHaveAttribute("data-place", "appearance");
    await expect(setting(page, "theme")).toHaveAttribute("data-lit", "true");
    await page.getByTestId("settings-search").fill("zzzz");
    await expect(page.getByTestId("settings-search-none")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("settings-search")).toHaveValue("");
  });

  test("SETPAGE-04: theme, text and density change the app, stay after a reload, and go back with one press", async ({ page }) => {
    await goToApp(page);
    await openSettings(page);
    await page.getByTestId("settings-theme-dark").click();
    await expect(page.locator("html")).toHaveClass(/dark/);
    await page.getByTestId("settings-theme-dark").press("ArrowLeft");
    await expect(page.getByTestId("settings-theme-light")).toHaveAttribute("aria-checked", "true");
    await expect(page.locator("html")).not.toHaveClass(/dark/);

    const text = setting(page, "fontSize").getByRole("slider");
    await text.focus();
    const put = saved(page, '"fontSize":16');
    for (let i = 0; i < 3; i++) await page.keyboard.press("ArrowRight");
    await expect(text).toHaveAttribute("aria-valuenow", "16");
    await put;
    await page.reload();
    await expect(setting(page, "fontSize").getByRole("slider")).toHaveAttribute("aria-valuenow", "16");
    await expect(page.getByTestId("settings-theme-light")).toHaveAttribute("aria-checked", "true");
    await setting(page, "fontSize").getByRole("button").click();
    await expect(setting(page, "fontSize").getByRole("slider")).toHaveAttribute("aria-valuenow", "13");
    await expect(setting(page, "fontSize").getByRole("button")).toHaveCount(0);
  });

  test("SETPAGE-04b: the column's picture follows the choices, and they stay", async ({ page }) => {
    await goToApp(page);
    await openSettings(page, "sidebar");
    const picture = page.getByTestId("settings-column-preview");
    await expect(picture.locator('[data-preview-row="archived"]')).toHaveCount(0);
    await page.getByTestId("settings-archived").click();
    await expect(picture.locator('[data-preview-row="archived"]')).toHaveCount(1);
    // The suite starts with this one on, away from the app's default: the way back shows, and leaves with the change.
    const closes = page.getByTestId("settings-closeArchives");
    await expect(closes).toHaveAttribute("aria-checked", "true");
    const back = setting(page, "closeArchives").getByRole("button");
    await expect(back).toHaveCount(1);
    await page.setViewportSize({ width: 1440, height: 700 });
    await closes.scrollIntoViewIfNeeded();
    await expect(picture).toBeInViewport({ ratio: 0.5 });
    const put = saved(page, '"closeArchives":false');
    await closes.click();
    await put;
    await page.reload();
    await expect(closes).toHaveAttribute("aria-checked", "false");
    await expect(back).toHaveCount(0);
  });

  test("SETPAGE-04c: the number on the Dock, the finished ones and the background command are kept by the server", async ({ page }) => {
    await goToApp(page);
    await openSettings(page, "notifications");
    await page.getByTestId("settings-dock-count").click();
    await page.getByRole("option").nth(1).click();
    await page.getByTestId("settings-finished-seen").click();
    await page.getByRole("option").nth(3).click();
    await openSettings(page, "agents/commandLimit");
    await page.getByTestId("settings-command-limit").click();
    await page.getByRole("option").nth(2).click();
    await expect.poll(async () => page.evaluate(async () => {
      const s = await (await fetch("/api/app-settings")).json();
      const v = s.settings ?? s;
      return [v.dockCount, v.finishedSeenAfterHours, v.commandMaxMinutes];
    })).toEqual(["needs-you", 24, 60]);
  });

  test("SETPAGE-04d: every select has one width and ends on one edge", async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await goToApp(page);
    await openSettings(page, "agents");
    await expect(setting(page, "defaultProvider")).toBeVisible();
    const boxes = await page.locator('[data-testid="settings-pane"] [data-setting] > div > [role="combobox"]').evaluateAll((els) => els.map((e) => {
      const r = e.getBoundingClientRect();
      return [Math.round(r.width), Math.round(r.right)];
    }));
    expect(boxes.length).toBeGreaterThan(4);
    expect(new Set(boxes.map(([w]) => w)).size).toBe(1);
    expect(new Set(boxes.map(([, r]) => r)).size).toBe(1);
  });
});

const PROVIDERS = {
  defaultProvider: "claude-code",
  providers: [
    { name: "claude-code", label: "Claude", status: "ready", isDefault: true, models: ["claude-opus-4-6", "claude-sonnet-4-6", "claude-haiku-4-5"], requirements: [], version: "2.4.1", binaryPath: "/usr/local/bin/claude", fetchedAt: "2026-12-23T10:00:00.000Z", subscription: { type: "max", tier: "default_claude_max_20x" } },
    { name: "codex", label: "Codex", status: "ready", isDefault: false, models: ["gpt-5.5", "gpt-5.5-mini"], requirements: [], version: "0.98.0", binaryPath: "/usr/local/bin/codex", fetchedAt: "2026-12-23T10:00:00.000Z" },
  ],
};

async function stageAgents(page: Page, hub: boolean) {
  const now = Date.now();
  await page.route("**/api/providers/snapshot*", (r) => r.fulfill(json({ generatedAt: "2026-12-23T10:00:00.000Z", ...PROVIDERS })));
  await page.request.post("/api/test/plan-usage", { data: { fiveHour: { utilization: 38, resetsAtMs: now + 2 * 3_600_000 }, sevenDay: { utilization: 61, resetsAtMs: now + 3 * DAY } } });
  await page.route("**/api/usage/projects/quota*", (r) => r.fulfill(json({
    quotaHistory: true, cachedAt: new Date(now).toISOString(),
    projects: [["website", 11, 20], ["restaurant", 6, null], ["trip", 2, null]].map(([name, used, limit]) => ({
      projectId: `p-${name}`, projectPath: `/work/${name}`, points24h: used, points7d: Number(used) * 3, weighted24h: 1, weighted7d: 1, limit, limitUnit: "pct", limitValue: limit,
      measured24h: used, brakePoints24h: used, brakeCents24h: 0,
      surfaces: { chat: { points24h: used, points7d: used }, board: { points24h: 0, points7d: 0 }, automation: { points24h: 0, points7d: 0 }, outside: { points24h: 0, points7d: 0 } }, topChats: [],
    })),
  })));
  if (!hub) {
    await page.route("**/api/hub-live*", (r) => r.fulfill(json({})));
    await page.route("**/api/hub/**", (r) => r.fulfill({ status: 404, body: "" }));
    await page.route("**/api/switchboard/**", (r) => r.fulfill({ status: 404, body: "" }));
  }
}

// The reading lives in the server's memory: left behind it would dress the next spec's selector.
test.afterEach(async ({ request }) => { await request.post("/api/test/plan-usage", { data: { clear: true } }); });

test.describe("Agents", () => {
  test("SETPAGE-05: with no hub the page is whole: bars from the plan, no error, no money", async ({ page }) => {
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await stageAgents(page, false);
    await goToApp(page);
    await openSettings(page, "agents");
    const claude = page.locator('[data-testid="settings-provider"][data-provider="claude-code"]');
    await expect(claude.getByTestId("quota-5h")).toHaveAttribute("data-pct", "38");
    await expect(claude.getByTestId("quota-week")).toHaveAttribute("data-pct", "61");
    await expect(page.getByTestId("settings-finished-alone")).toBeAttached();
    await expect(page.getByTestId("accounts-rules")).toHaveCount(0);
    await claude.getByRole("button").first().click();
    await expect(claude.getByTestId("settings-models")).toBeVisible();
    await expect(claude.getByTestId("provider-detail-claude-code")).toBeVisible();
    await expect(page.getByTestId("settings-pane")).not.toContainText(/[$€]/);
    expect(errors).toEqual([]);
  });

  test("SETPAGE-05b: the proposed limit is dragged over what the projects used, and given to who has none", async ({ page }) => {
    await stageAgents(page, false);
    const given: unknown[] = [];
    await page.route("**/api/projects/quota-limit*", async (r) => {
      if (r.request().method() !== "POST") return r.fallback();
      given.push(r.request().postDataJSON());
      return r.fulfill(json({ value: 12, unit: "pct" }));
    });
    await goToApp(page);
    await openSettings(page, "agents/projectLimit");
    const line = setting(page, "projectLimit").getByRole("slider");
    await line.focus();
    await page.keyboard.press("ArrowRight");
    await page.keyboard.press("ArrowRight");
    await expect(line).toHaveAttribute("aria-valuenow", "12");
    await page.getByTestId("settings-limit-summary").getByRole("button").click();
    await expect.poll(() => given).toEqual([
      { path: "/work/restaurant", limit: 12, unit: "pct" },
      { path: "/work/trip", limit: 12, unit: "pct" },
    ]);
  });
});

test.describe("Agents, where a usage hub answers", () => {
  let hub: FakeHub | null = null;
  test.beforeAll(async ({ request }) => {
    hub = await startFakeHub();
    await expect.poll(async () => {
      const live = (await (await request.get("/api/hub-live")).json()) as { pace?: { data?: unknown[] } };
      return live.pace?.data?.length ?? 0;
    }, { timeout: 30_000 }).toBeGreaterThan(0);
  });
  test.afterAll(async () => { await hub?.close(); });

  test("SETPAGE-05c: a provider's row compares its accounts, and the rules of the hub are on the page", async ({ page }) => {
    await page.route("**/api/providers/snapshot*", (r) => r.fulfill(json({ generatedAt: "2026-12-23T10:00:00.000Z", ...PROVIDERS })));
    await goToApp(page);
    await openSettings(page, "agents");
    const claude = page.locator('[data-testid="settings-provider"][data-provider="claude-code"]');
    await expect.poll(() => claude.locator('[data-testid="quota-week"][data-pct]').count()).toBeGreaterThan(1);
    await expect(page.getByTestId("accounts-rules")).toBeAttached();
    await expect(page.getByTestId("settings-finished-alone")).toHaveCount(0);
    await claude.getByRole("button").first().click();
    await expect(page.getByTestId("settings-accounts")).toContainText("lavoro@example.com");
    await expect(page.getByTestId("settings-pane")).not.toContainText(/[$€]\s?\d|\d\s?[$€]/);
    expect(await axeViolations(page)).toEqual([]);
  });
});

for (const [width, height] of [[375, 812], [768, 1024], [1440, 900], [3440, 1440]] as const) {
  test(`SETPAGE-04e: at ${width} nothing is cut or scrolls sideways, and axe finds nothing, light and dark`, async ({ page }) => {
    test.setTimeout(180_000);
    await page.setViewportSize({ width, height });
    await stageAgents(page, false);
    await goToApp(page);
    for (const scheme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme: scheme, reducedMotion: "reduce" });
      for (const place of ["appearance", "sidebar", "notifications", "agents"]) {
        await openSettings(page, place);
        await expect(page.getByTestId("settings-pane")).toHaveAttribute("data-place", place);
        // The archived row is the palest thing the picture draws: it has to be read too.
        const archived = page.getByTestId("settings-archived");
        if (place === "sidebar" && (await archived.getAttribute("aria-checked")) === "false") await archived.click();
        const sideways = await page.getByTestId("settings-body").evaluate((body) => body.scrollWidth - body.clientWidth);
        expect.soft(sideways, `${place} ${scheme}`).toBeLessThanOrEqual(1);
        const cut = await page.getByTestId("settings-body").locator('[role="combobox"] .truncate').evaluateAll((els) => els.filter((e) => e.scrollWidth > e.clientWidth + 1).map((e) => e.textContent));
        expect.soft(cut, `${place} ${scheme}`).toEqual([]);
        if (width === 3440 && place !== "agents") await expect(page.locator('[data-testid^="settings-section-"]')).toHaveCount(3);
        expect.soft(await axeViolations(page), `${place} ${scheme}`).toEqual([]);
      }
    }
  });
}
