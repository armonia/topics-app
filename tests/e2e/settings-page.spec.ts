/**
 * THE SETTINGS PAGE (openspec settings, SETPAGE-01/02/04/05/07).
 *
 * Every choice is made with the real control and read back after a reload: a
 * page that only looks right is the failure this file is for. The hub is faked
 * in one half and absent in the other, because most installations have none.
 *
 * @covers SETPAGE-01, SETPAGE-02, SETPAGE-04, SETPAGE-05, SETPAGE-07, SETPAGE-08
 */
import { resolve } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { hermetic } from "./fixtures/hermetic";
import { goToApp } from "./helpers";
import { openProfileMenu, pickSettingsSection } from "./helpers/open-perf-panel";
import { startFakeHub, type FakeHub } from "./helpers/fake-hub";
import { VIDEO_ON } from "./video-evidence";
import { SETTINGS } from "../../client/src/components/SettingsPage/settingsNav";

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
  test("SETPAGE-01: the field opens it as a tab, and an address leads to its setting, lit", async ({ page }) => {
    await goToApp(page);
    await page.keyboard.press("ControlOrMeta+k");
    const palette = page.getByTestId("command-palette");
    await palette.getByTestId("browser-new-tab-input").fill("impostazioni");
    await palette.locator('[data-testid="new-tab-row"][data-value="settings"]').click();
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

  test("SETPAGE-08: every setting of the page is the menu's row and a section away", async ({ page }) => {
    // The whole list, written out: a setting that leaves the page has to leave this list by hand.
    const PAGES = {
      appearance: ["theme", "fontSize", "density", "chatWidth", "language", "timeZone"],
      sidebar: ["tabs", "order", "boardRow", "archived", "closeArchives", "pinnedClosable", "footMemory", "footCpu", "footFps"],
      notifications: ["notices", "noticeTypes", "noticeVolume", "noticeRepeat", "noticeAgain", "quietHours", "noticeWhileOpen", "dockCount", "finishedSeen", "noticeAppClosed"],
      agents: [
        "providers", "defaultProvider", "defaultModel", "effort", "fast", "subagentModel",
        "runtime", "checkpoints", "keepAwake", "commandLimit", "readable", "mediaCleanup",
        "projectLimit", "subagentCaps", "consumption", "rotation",
        "worktrees", "diskFloor", "copiesPerProject", "idleBranch", "copiesFolder", "quarantineDays", "otherCopies",
        "rustBuild", "deletableFolders", "finishedPhrases",
      ],
      connections: ["mcpServers", "calendar", "mailRules"],
      devices: ["thisDevice", "devices", "machines", "accesses"],
      people: ["profileCard", "plan", "friends", "organizations", "privacy", "outside"],
      system: ["health", "agentsJobs", "performance", "terminals", "diskSpace", "agentTools"],
      help: ["version", "shortcuts", "transfer", "firstRun", "support", "restart"],
    };
    // Drawn only where they mean something: the desktop app, or an installation with a usage hub.
    // They sit on the same pages, so the same road holds for them too.
    const CONDITIONAL = ["openAtLogin", "floatingSplits", "relaunch", "background", "reserveKeys", "brake", "archivedAccounts", "processes"];
    expect([...Object.values(PAGES).flat(), ...CONDITIONAL].sort()).toEqual(SETTINGS.map((s) => s.id).sort());
    await goToApp(page);
    for (const [section, ids] of Object.entries(PAGES)) {
      await openProfileMenu(page); // the user card
      await page.getByTestId("topics-menu-settings-row").click(); // the Settings row
      await pickSettingsSection(page, section as keyof typeof PAGES); // the index
      await expect(page.getByTestId("settings-pane")).toHaveAttribute("data-place", section);
      for (const id of ids) await expect(setting(page, id).first(), `${section}/${id}`).toBeVisible();
    }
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

  test("SETPAGE-04j: each figure at the foot of the column is put away by its switch, in the picture and in the app, and stays so", async ({ page }) => {
    await goToApp(page);
    await openSettings(page, "sidebar");
    const card = page.getByTestId("identity-block");
    const picture = page.getByTestId("settings-column-preview").locator("[data-preview-foot]");
    await expect(picture).toContainText("60 fps");
    for (const [id, figure, sample] of [["footMemory", "figure-memory", "402 MB"], ["footCpu", "figure-cpu", "5%"], ["footFps", "figure-fps", "60 fps"]] as const) {
      await expect(card.getByTestId(figure)).toBeVisible({ timeout: 20_000 });
      const put = saved(page, `"${id}":false`);
      await page.getByTestId(`settings-${id}`).click();
      await expect(card.getByTestId(figure)).toHaveCount(0);
      await expect(picture).not.toContainText(sample);
      await put;
    }
    await expect(card.getByTestId("identity-name")).toBeVisible();
    await page.reload();
    await expect(page.getByTestId("settings-footFps")).toHaveAttribute("aria-checked", "false");
    await expect(card.getByTestId("figure-fps")).toHaveCount(0);
    // The value it was born with is beside its name, one press away.
    await setting(page, "footFps").getByRole("button").click();
    await expect(card.getByTestId("figure-fps")).toBeVisible({ timeout: 20_000 });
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

const COPIES = { worktreeDiskFloorGb: null, worktreeRoot: null, agentDeletableFolders: null, finishedSessionPhrases: null };

test.describe("Working copies", () => {
  test.beforeEach(async ({ page, request }) => {
    await request.put("/api/app-settings", { data: COPIES });
    await page.route("**/api/machines/worktrees", (r) => r.fulfill(json({ machines: [{ machineId: "local", name: "Studio", local: true, status: "online", supported: true, summary: { root: "/work/copies", count: 9, bytes: 4e9, rootFreeGb: 64, foreign: 0, ghosts: 0, orphans: 0, scanMs: 3, at: new Date().toISOString() } }] })));
  });
  test.afterAll(async ({ request }) => { await request.put("/api/app-settings", { data: COPIES }); });
  const stored = async (page: Page) => ((await (await page.request.get("/api/app-settings")).json()) as { settings: Record<string, unknown> }).settings;

  test("SETPAGE-07: every choice of the section is in sight, and a search leads to one, lit", async ({ page }) => {
    await goToApp(page);
    await openSettings(page, "agents");
    for (const id of ["diskFloor", "copiesPerProject", "idleBranch", "rustBuild", "deletableFolders", "finishedPhrases"]) await expect(setting(page, id)).toBeVisible();
    await page.getByTestId("settings-search").fill("cargo");
    await page.locator("#settings-search-results").getByText("Build di Rust").click();
    await expect(setting(page, "rustBuild")).toBeInViewport();
    await expect(setting(page, "rustBuild")).toHaveAttribute("data-lit", "true");
  });

  test("SETPAGE-07b: the disk is chosen beside what is free, and reaches the server once it rests", async ({ page }) => {
    await goToApp(page);
    await openSettings(page, "agents/diskFloor");
    await expect(page.getByTestId("floor-now")).toHaveText("64 GB liberi adesso");
    const sent: string[] = [];
    page.on("request", (r) => { if (r.method() === "PUT" && r.url().endsWith("/api/app-settings")) sent.push(r.postData() ?? ""); });
    const line = setting(page, "diskFloor").getByRole("slider");
    await line.focus();
    for (let i = 0; i < 8; i += 1) await page.keyboard.press("ArrowRight");
    await expect(page.getByTestId("disk-floor-value")).toHaveText("20 GB");
    await expect.poll(async () => (await stored(page)).worktreeDiskFloorGb).toBe(20);
    expect(sent).toHaveLength(1);
    await page.keyboard.press("End");
    await expect(setting(page, "diskFloor")).toContainText("Adesso ce n’è di meno");
    await setting(page, "diskFloor").getByRole("button", { name: "Torna a 12 GB" }).click();
    await expect.poll(async () => (await stored(page)).worktreeDiskFloorGb).toBe(12);
  });

  test("SETPAGE-07c: folders and phrases are lists, a refused entry stays in its field", async ({ page }) => {
    await goToApp(page);
    await openSettings(page, "agents/deletableFolders");
    await page.getByTestId("settings-deletableFolders-add").click();
    const field = page.getByTestId("settings-deletableFolders-field");
    await field.fill("/");
    await field.press("Enter");
    await expect(page.getByTestId("settings-deletableFolders").getByRole("alert")).toContainText("Non aggiunta");
    await expect(field).toHaveValue("/");
    expect((await stored(page)).agentDeletableFolders).toBeNull();
    // A new folder widens what agents can do: where the machine holds the person's key the server wants
    // the signature, which no test can give. Only that answer is played; the refusal above was the server's.
    let folders: string | null = null;
    await page.route("**/api/app-settings", async (route) => {
      const body = route.request().method() === "PUT" ? (route.request().postDataJSON() as Record<string, unknown>) : null;
      if (body && "agentDeletableFolders" in body) folders = body.agentDeletableFolders as string | null;
      else if (body) return route.continue();
      await route.fulfill(json({ ok: true, settings: { ...(await stored(page)), agentDeletableFolders: folders } }));
    });
    await field.fill("/srv/offload-e2e");
    await field.press("Enter");
    await expect(field).toHaveCount(0);
    expect(folders).toBe("/srv/offload-e2e");
    await page.reload();
    const remove = page.getByRole("button", { name: "Togli /srv/offload-e2e" });
    await remove.click();
    await expect(remove).toHaveCount(0);
    expect(folders).toBeNull();
    await page.unroute("**/api/app-settings");
    await page.reload();

    // No phrase left means never: the first ones do not come back by themselves.
    const phrases = page.getByTestId("settings-finishedPhrases");
    for (const p of ["you can close this", "puoi chiuderla"]) await phrases.getByRole("button", { name: `Togli ${p}` }).click(); // allow-italian: a phrase chats really end with
    await expect(phrases).toContainText("Spento");
    await expect.poll(async () => (await stored(page)).finishedSessionPhrases).toBe("off");
    await phrases.getByRole("button", { name: /Torna a/ }).click();
    await expect.poll(async () => (await stored(page)).finishedSessionPhrases).toBeNull();
    await expect(phrases.getByRole("listitem")).toHaveCount(2);

    await page.getByTestId("settings-copiesFolder-edit").click();
    await page.getByTestId("settings-copiesFolder-field").fill("copies/here");
    await page.getByTestId("settings-copiesFolder-save").click();
    await expect(page.getByTestId("settings-copiesFolder")).toContainText("serve un percorso assoluto");
    expect((await stored(page)).worktreeRoot).toBeNull();
  });

  test("SETPAGE-07d: the ages of the cleanup show only when it is on, the layout model is a select, the free models are one row", async ({ page }) => {
    let enabled = false;
    await page.route("**/api/media-cleanup", async (r) => {
      if (r.request().method() === "PUT") enabled = (r.request().postDataJSON() as { enabled: boolean }).enabled;
      await r.fulfill(json({ rule: { enabled, proofDays: 30, videoDays: 14, dedupe: true, junkFolders: true }, pending: [], pendingCount: 0, pendingBytes: 0, lastRun: null }));
    });
    await page.route("**/api/providers/endpoints/free-router/usage", (r) => r.fulfill(json({ usage: { day: "2026-12-24", total_tokens: 5200, channels: [
      { id: "north/small", requests: 4, tokens: 5000, estimated: 0, cap: { unit: "tokens", limit: 20000, period: "day" }, remaining: 15000, benched: null },
      { id: "south/tiny", requests: 1, tokens: 200, estimated: 0, cap: null, remaining: null, benched: null },
    ] } })));
    await stageAgents(page, false);
    await goToApp(page);
    await openSettings(page, "agents/mediaCleanup");
    await expect(page.getByTestId("media-cleanup-proofDays")).toHaveCount(0);
    await setting(page, "mediaCleanup").getByRole("switch").click();
    await expect(page.getByTestId("media-cleanup-proofDays")).toHaveValue("30");
    await expect(page.getByTestId("media-cleanup-videoDays")).toHaveValue("14");
    await expect(page.getByRole("combobox", { name: "Modello che impagina" })).toContainText("Haiku 5.5");

    const free = page.getByTestId("settings-free-models");
    await expect(free).toContainText("2 modelli · Gratuiti oggi");
    await expect(page.getByTestId("settings-free-model")).toHaveCount(0);
    await free.getByRole("button").click();
    await expect(page.getByTestId("settings-free-model")).toHaveCount(2);
    await expect(free.getByRole("meter", { name: "north/small" })).toHaveAttribute("aria-valuenow", "25");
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
    // A fixed theme ignores the system's scheme, and the "dark" pass would measure the light page.
    await openSettings(page);
    await page.getByTestId("settings-theme-system").click();
    for (const scheme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme: scheme, reducedMotion: "reduce" });
      await expect(page.locator("html")).toHaveClass(scheme === "dark" ? /dark/ : /^(?!.*dark)/);
      // The last address brings the cleanup of the working copies into view: it is measured too.
      for (const place of ["appearance", "sidebar", "notifications", "agents", "agents/rustBuild"]) {
        await openSettings(page, place);
        await expect(page.getByTestId("settings-pane")).toHaveAttribute("data-place", place.split("/")[0]);
        // In a narrow page the words sit above the bars: one line down the list would cross the numbers.
        if (place === "agents") {
          await expect(page.getByTestId("threshold-piece").first()).toBeVisible({ visible: width < 1440 });
          await expect(page.getByTestId("threshold-line")).toBeVisible({ visible: width >= 1440 });
        }
        if (place.includes("/")) await expect(setting(page, "rustBuild")).toBeVisible();
        // The waveforms are drawn one at a time after the page.
        if (place === "notifications") await expect(page.getByTestId("notice-scene").locator("svg rect").first()).toBeVisible();
        // Uploaded by the CI as `visual-proof-shots-<shard>`: the pages, light and dark, at the four widths.
        if (!place.includes("/")) {
          await page.getByTestId("settings-body").evaluate((body) => body.scrollTo(0, 0));
          await page.screenshot({ path: `test-results/visual-proof/settings-${place}-${scheme}-${width}.png` });
        }
        // The archived row is the palest thing the picture draws: it has to be read too.
        const archived = page.getByTestId("settings-archived");
        const shown = place === "sidebar" && (await archived.getAttribute("aria-checked")) === "false";
        if (shown) await archived.click();
        const sideways = await page.getByTestId("settings-body").evaluate((body) => body.scrollWidth - body.clientWidth);
        expect.soft(sideways, `${place} ${scheme}`).toBeLessThanOrEqual(1);
        const cut = await page.getByTestId("settings-body").locator('[role="combobox"] .truncate').evaluateAll((els) => els.filter((e) => e.scrollWidth > e.clientWidth + 1).map((e) => e.textContent));
        expect.soft(cut, `${place} ${scheme}`).toEqual([]);
        if (width === 3440 && !place.startsWith("agents")) await expect(page.locator('[data-testid^="settings-section-"]')).toHaveCount(3);
        expect.soft(await axeViolations(page), `${place} ${scheme}`).toEqual([]);
        if (shown) await archived.click();
      }
    }
  });
}
