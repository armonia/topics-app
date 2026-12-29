/**
 * One door to Agents: «Now», the automations, the channels, an agent's page, at
 * four widths and in both themes, with nothing at all, with 117 automations and
 * with the channels not answering. The channel service is faked in the page;
 * the jobs and the projects are real.
 *
 * @covers AGENTS-ONE-DOOR-01
 * @covers AGENTS-ONE-DOOR-02
 * @covers AGENTS-ONE-DOOR-03
 */
import { expect, type Page } from "@playwright/test";
import { mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "./fixtures/layout.fixture";
import { hermetic } from "./fixtures/hermetic";
import { goToApp } from "./helpers";
import { automationHead, openAgentPage, openAgentsPlace, openAutomations, groupBy } from "./helpers/agents-door";
import { resetPaneStore } from "./helpers/api-fixtures";
import { canonicalTmpRoot, removeTmpDir } from "./helpers/file-project";
import { E2E_BASE } from "./helpers/test-server";
import { VIDEO_ON } from "./video-evidence";

hermetic(test);
test.use({ video: VIDEO_ON });
test.describe.configure({ mode: "serial", timeout: 150_000 });

// Uploaded by the CI as `visual-proof-shots-<shard>`: the design-system gate wants them.
const SHOTS = "test-results/visual-proof";
const AXE_PATH = resolve(__dirname, "../../node_modules/axe-core/axe.min.js");
const WIDTHS = [375, 768, 1440, 3440];
const ROOT = `${canonicalTmpRoot()}/e2e-one-door-${Date.now()}`;
const ids = new Map<string, string>();

const MIN = 60_000;
const chat = (id: string, extra: object = {}) => ({ channel: "discord", chat: id, account: "main", active: true, mention: false, senders: [], denied: [], hasSystem: false, system: "", routed: false, twoAgents: false, followedBy: ["ada"], ...extra });
const REGISTRY = {
  health: { ok: true, text: "ok" }, issues: [], routes: [],
  agents: [
    { id: "ada", name: "Ada", job: "Coordina i lavori e risponde ai clienti", workspace: "/w/ada", persona: { "IDENTITY.md": "# Ada", "SOUL.md": "" }, accounts: [{ channel: "discord", account: "main", token: "" }], chats: [chat("*"), chat("700"), chat("701", { mention: true }), chat("39", { channel: "whatsapp" })], jobs: [], model: { engine: null, perChannel: {} } },
    { id: "scout", name: "Scout", job: "Cerca e controlla", workspace: "/w/scout", persona: {}, accounts: [], chats: [], jobs: [], model: { engine: null, perChannel: {} } },
  ],
};

async function fakeChannels(page: Page, { registry = REGISTRY as unknown, turns = true } = {}) {
  const json = (body: unknown) => ({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
  await page.route((url) => url.pathname === "/api/agent-config", (r) => r.fulfill(json(registry)));
  await page.route((url) => url.pathname === "/api/agent-channels", (r) => r.fulfill(json({ titles: { "700": "#lancio", "701": "#clienti" } })));
  await page.route((url) => url.pathname === "/api/agent-channels/places", (r) => r.fulfill(json({ places: { "700": { server: "Studio" }, "701": { server: "Studio" }, "700:9": { server: "Studio", thread: "Prezzi nuovi" } } })));
  await page.route((url) => url.pathname === "/api/agent-channels/activity", (r) => r.fulfill(json({ days: 7, rows: [], turns: !turns ? [] : [
    { agent: "ada", channel: "discord", chat: "700", title: "#lancio", state: "working", created: Date.now() - MIN, error: null, text: "La pagina prezzi va bene così?", sender: "Marta" },
    { agent: "ada", channel: "discord", chat: "701", title: "#clienti", state: "done", created: Date.now() - 120 * MIN, error: null, text: "Pubblichiamo stasera", sender: "Leo" },
  ] })));
  await page.route((url) => url.pathname === "/api/agent-channels/messages", (r) => r.fulfill(json({ messages: [{ id: 1, thread: null, text: "La pagina prezzi va bene così?", state: "working", created: Date.now() - MIN, sender: "Marta" }] })));
  await page.route("**/api/system/agents-health*", (r) => r.fulfill(json({ problems: [], count: 0, types: [] })));
  await page.route("**/api/agent-permissions/stopped**", (r) => r.fulfill(json({ rows: [], total: 0, page: 1, pageSize: 10 })));
}

async function cleanJobs(page: Page) {
  const { jobs } = await (await page.request.get(`${E2E_BASE}/api/scheduled-jobs`)).json() as { jobs: Array<{ id: string }> };
  await Promise.all(jobs.map((job) => page.request.delete(`${E2E_BASE}/api/scheduled-jobs/${job.id}`, { headers: { "X-Topics-Action-Origin": "interface" } })));
}

async function makeJob(page: Page, name: string, extra: object = {}, byPerson = true) {
  const response = await page.request.post(`${E2E_BASE}/api/scheduled-jobs`, {
    // Made as the person makes it: without the mark the row would wait for them.
    headers: byPerson ? { "X-Topics-Action-Origin": "interface" } : {},
    data: { name, createdBy: "user", enabled: false, schedule: { kind: "cron", expr: "0 9 * * *", tz: "UTC" }, action: { kind: "command", argv: ["true"], cwd: "/" }, ...extra },
  });
  expect(response.ok(), await response.text()).toBe(true);
}

/** The four widths, light and dark: nothing wider than its pane, and at 3440 a reading width. */
async function shoot(page: Page, name: string, testId: string, reopen?: () => Promise<void>) {
  for (const width of WIDTHS) {
    await page.setViewportSize({ width, height: 900 });
    const view = page.getByTestId(testId);
    await expect(view).toBeVisible({ timeout: 20_000 });
    // The phone width mounts the view again, folded, a moment after the resize: opened until it stays open.
    if (reopen) await expect(reopen).toPass({ timeout: 20_000 });
    await expect.poll(() => view.evaluate((el) => el.scrollWidth <= el.clientWidth + 1), { message: `${name} overflows at ${width}` }).toBe(true);
    if (width === 3440) expect((await view.boundingBox())!.width).toBeLessThanOrEqual(1024);
    for (const colorScheme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme });
      await page.screenshot({ path: `${SHOTS}/${name}-${width}${colorScheme === "dark" ? "-dark" : ""}.png` });
    }
    await page.emulateMedia({ colorScheme: "light" });
  }
  await page.setViewportSize({ width: 1440, height: 900 });
}

async function axe(page: Page, testId: string) {
  await page.addScriptTag({ path: AXE_PATH });
  const violations = await page.evaluate(async (id) => {
    const run = (window as unknown as { axe: { run: (c: unknown, o: unknown) => Promise<{ violations: Array<{ id: string; help: string; nodes: Array<{ html: string }> }> }> } }).axe.run;
    return (await run({ include: [[`[data-testid="${id}"]`]] }, { resultTypes: ["violations"] })).violations.map((v) => `${v.id}: ${v.nodes[0]?.html.slice(0, 160)}`);
  }, testId);
  expect(violations).toEqual([]);
}

test.beforeAll(async ({ request }) => {
  mkdirSync(SHOTS, { recursive: true });
  for (const name of ["Sito Orchidea", "Acquario"]) {
    const path = `${ROOT}/${name.toLowerCase().replace(" ", "-")}`;
    mkdirSync(path, { recursive: true });
    const response = await request.post(`${E2E_BASE}/api/projects`, { data: { name, slug: `${name.toLowerCase().replace(" ", "-")}-${Date.now()}`, path } });
    expect(response.ok(), await response.text()).toBe(true);
    ids.set(name, (await response.json() as { id: string }).id);
  }
});
test.afterAll(async ({ request }) => {
  for (const id of ids.values()) await request.delete(`${E2E_BASE}/api/projects/${id}`).catch(() => {});
  removeTmpDir(ROOT);
});
test.beforeEach(async ({ page }) => {
  await resetPaneStore(page.request, []);
  await cleanJobs(page);
  await page.setViewportSize({ width: 1440, height: 900 });
});
test.afterEach(async ({ page }) => { await cleanJobs(page); });

test("nothing at all: every place says so and says what it is for", async ({ page }) => {
  await fakeChannels(page, { registry: { agents: [], issues: [], health: null, routes: [] }, turns: false });
  await goToApp(page);
  const pane = await openAgentsPlace(page, "now");
  await expect(pane.getByTestId("now-waits")).toContainText("Niente aspetta te.");
  await expect(pane.getByTestId("now-work")).toHaveAttribute("data-count", "0");
  // An empty box is its sentence, with no zero beside the title.
  await expect(pane.getByTestId("now-work").getByText("0", { exact: true })).toHaveCount(0);
  await shoot(page, "agents-empty", "agents-now");
  await pane.getByTestId("agents-place-automations").click();
  await expect(pane.getByTestId("automations-none")).toBeVisible();
  await pane.getByTestId("agents-place-channels").click();
  await expect(pane.getByTestId("channels-empty")).toBeVisible();
});

test("now, the list, the channels and an agent, with work in each", async ({ page }) => {
  await fakeChannels(page);
  const site = (await (await page.request.get(`${E2E_BASE}/api/all-boards/projects`)).json() as { projects: Array<{ projectId: string; name: string }> }).projects.find((p) => p.name === "Sito Orchidea")!.projectId;
  await makeJob(page, "Indice dei documenti", { projectId: site });
  await makeJob(page, "Copia notturna", { projectId: site, schedule: { kind: "every", minutes: 60 } });
  await makeJob(page, "Bandi e gare", { createdBy: "external-cli" }, false);
  await makeJob(page, "Rinnovo del dominio", { schedule: { kind: "at", at: "2030-01-05T09:00:00.000Z" } });
  await goToApp(page);

  const pane = await openAgentsPlace(page, "now");
  const waiting = pane.getByTestId("now-waits").getByTestId("now-row").filter({ hasText: "Bandi e gare" });
  await expect(waiting.getByTestId("now-switch-on")).toBeVisible({ timeout: 20_000 });
  await expect(pane.getByTestId("now-work")).toContainText("#lancio");
  await axe(page, "agents-now");
  await shoot(page, "agents-now", "agents-now");

  await pane.getByTestId("agents-place-automations").click();
  const list = pane.getByTestId("automations-pane");
  // No hub in this installation: nothing of it is drawn, not even that it does not answer.
  await expect(list.getByTestId("automations-hub-state")).toHaveCount(0);
  await expect(list.getByTestId("automations-hub-down")).toHaveCount(0);
  const group = (id: string) => list.locator(`[data-testid="automations-group"][data-group="${id}"]`);
  await groupBy(page, "Per progetto");
  await expect(group("name:Sito Orchidea").getByTestId("automation-row")).toHaveCount(2);
  await expect(group("once")).toContainText("Rinnovo del dominio");
  const docs = list.getByTestId("automation-row").filter({ hasText: "Indice dei documenti" });
  await expect(docs.getByTestId("automation-when")).toHaveText("ogni giorno alle 9 · Script");
  const unfold = async () => { if ((await docs.getAttribute("data-open")) !== "true") await automationHead(docs).click(); await expect(docs.getByTestId("sj-run")).toBeVisible({ timeout: 2_000 }); };
  await unfold();
  // Deleting is one step further than the everyday commands.
  await expect(docs.getByTestId("sj-run")).toBeVisible();
  await expect(page.getByTestId("sj-delete")).toHaveCount(0);
  await docs.getByTestId("sj-more").click();
  await expect(page.getByTestId("sj-delete")).toBeVisible();
  await page.screenshot({ path: `${SHOTS}/agents-more-1440.png` });
  await page.keyboard.press("Escape");
  await axe(page, "automations-pane");
  await shoot(page, "agents-automations", "automations-pane", unfold);

  await pane.getByTestId("agents-place-channels").click();
  const launch = pane.locator('[data-testid="channel-row"][data-chat="700"]');
  await expect(launch).toContainText("Marta: La pagina prezzi va bene così?");
  const look = async () => { if ((await launch.getAttribute("data-open")) !== "true") await launch.getByRole("button").first().click(); await expect(launch.getByTestId("channel-open")).toBeVisible({ timeout: 2_000 }); };
  await look();
  await expect(launch.getByTestId("channel-threads")).toHaveText("Prezzi nuovi");
  // One line per setting: its name on the left, its control on the right.
  const settings = launch.getByTestId("channel-settings");
  for (const name of ["Risponde", "Solo se citato", "Chi segue", "Progetto", "Persone", "Istruzioni", "Discussioni"]) await expect(settings.getByText(name, { exact: true })).toBeVisible();
  await expect(launch.getByTestId("channel-agent")).toContainText("Ada");
  // The project chosen here is written on the project, and the row moves under it.
  await launch.getByTestId("channel-project").click();
  await page.getByRole("option", { name: "Acquario", exact: true }).click();
  await expect(pane.getByTestId("channels-group").first()).toContainText("Acquario");
  await expect.poll(async () => (await (await page.request.get(`${E2E_BASE}/api/projects`)).json() as { projects: Array<{ id: string; channelChats: string[] }> }).projects.find((p) => p.id === ids.get("Acquario"))!.channelChats).toEqual(["700"]);
  await axe(page, "channels-view");
  await shoot(page, "agents-channels", "channels-view", look);
  await look();
  await launch.getByTestId("channel-read").click();
  await expect(launch.getByTestId("project-channel-messages")).toContainText("La pagina prezzi va bene così?");

  await openAgentPage(page, "Ada");
  await expect(page.getByTestId("agent-activity-channels").getByTestId("channel-row")).toHaveCount(3);
  await axe(page, "agent-detail");
  await shoot(page, "agents-agent", "agent-detail");
});

test("117 automations: what needs a look stays out, the rest folds, the search finds one", async ({ page }) => {
  await fakeChannels(page);
  for (let i = 0; i < 116; i += 20) await Promise.all(Array.from({ length: Math.min(20, 116 - i) }, (_, k) => makeJob(page, `Controllo ${String(i + k + 1).padStart(3, "0")}`)));
  await makeJob(page, "Zeta da accendere", { createdBy: "external-cli" }, false);
  await goToApp(page);
  const list = await openAutomations(page);
  await groupBy(page, "Per progetto");
  await expect(page.getByTestId("agents-place-automations")).toContainText("117", { timeout: 20_000 });
  await expect(list.getByTestId("automation-row").first()).toContainText("Zeta da accendere");
  await expect(list.getByTestId("automation-row")).toHaveCount(5);
  await expect(list.getByTestId("automations-more")).toContainText("112");
  // The group's own heading carries the choice: no bar repeats its number.
  await expect(list.getByTestId("project-links")).toHaveCount(0);
  await expect(list.locator('[data-testid="automations-group"][data-group="none"]').getByTestId("pl-open")).toHaveText("Scegli");
  await page.screenshot({ path: `${SHOTS}/agents-117-1440.png` });
  await list.getByTestId("pl-open").click();
  await expect(list.getByTestId("project-links").getByTestId("pl-row")).toHaveCount(117);
  await expect(list.getByTestId("pl-confirm")).toBeInViewport({ ratio: 1 });
  await list.getByTestId("pl-open").click();
  await list.getByTestId("automations-search").fill("controllo 099");
  await expect(list.getByTestId("automation-row")).toHaveCount(1);
  await list.getByTestId("automations-search").fill("");
  await list.getByTestId("automations-more").click();
  await expect(list.getByTestId("automation-row")).toHaveCount(117);
});

test("on an agent's page a row's switch that fails says why", async ({ page }) => {
  await fakeChannels(page);
  const at = new Date().toISOString();
  const job = {
    id: "scout-round", name: "Giro di Scout", projectId: null, schedule: { kind: "cron", expr: "0 9 * * *", tz: "UTC" }, action: { kind: "agent", prompt: "controlla", agentId: "scout" },
    deliver: null, policy: {}, enabled: false, shadow: false, nextRunAt: null, createdBy: "user", createdAt: at, updatedAt: at, waitsForSwitchOn: false, lastRun: null, day: [],
  };
  const json = (status: number, body: unknown) => ({ status, contentType: "application/json", body: JSON.stringify(body) });
  await page.route((url) => url.pathname === "/api/scheduled-jobs", (r) => r.fulfill(json(200, { jobs: [job], startsPaused: false })));
  await page.route((url) => url.pathname === "/api/scheduled-jobs/scout-round", (r) => r.fulfill(json(500, { error: "non si accende" })));
  await goToApp(page);
  await openAgentsPlace(page, "now");
  await openAgentPage(page, "Scout");
  await page.getByTestId("agent-activity-upcoming").getByTestId("automation-toggle").click();
  await expect(page.getByTestId("agent-activity").getByTestId("sj-error")).toHaveText("non si accende");
  await page.unrouteAll({ behavior: "ignoreErrors" });
});

test("who follows a channel is chosen from its line, and the choice is what the server is asked", async ({ page }) => {
  await fakeChannels(page);
  const asked: unknown[] = [];
  let refuse = false;
  await page.route((url) => url.pathname === "/api/agent-config/route", (r) => {
    asked.push(r.request().postDataJSON());
    return r.fulfill({ status: refuse ? 500 : 200, contentType: "application/json", body: JSON.stringify(refuse ? { error: "config not writable" } : { ok: true, service: "live" }) });
  });
  await goToApp(page);
  const pane = await openAgentsPlace(page, "channels");
  const launch = pane.locator('[data-testid="channel-row"][data-chat="700"]');
  await launch.getByRole("button").first().click();
  await expect(launch.getByTestId("channel-agent")).toContainText("Ada");
  await launch.getByTestId("channel-agent").click();
  await page.getByRole("option", { name: "Scout", exact: true }).click();
  await expect.poll(() => asked).toEqual([{ channel: "discord", chat: "700", agent: "scout" }]);
  // Refused: said on this page, where it was chosen.
  refuse = true;
  await launch.getByTestId("channel-agent").click();
  await page.getByRole("option", { name: "Scout", exact: true }).click();
  await expect(pane.getByTestId("agent-note")).toContainText("config not writable");
});

test("on a phone the row of places scrolls sideways and says there is more; a row opens in place", async ({ page }) => {
  await fakeChannels(page);
  await makeJob(page, "Indice a 375");
  await page.setViewportSize({ width: 1440, height: 900 });
  await goToApp(page);
  await openAutomations(page);
  await page.setViewportSize({ width: 375, height: 800 });
  const places = page.getByTestId("agents-places");
  await expect.poll(() => places.evaluate((el) => el.scrollWidth > el.clientWidth && getComputedStyle(el).maskImage !== "none")).toBe(true);
  await places.evaluate((el) => { el.scrollLeft = el.scrollWidth; });
  await expect(page.getByTestId("agent-overview-new")).toBeInViewport({ ratio: 0.9 });
  const item = page.getByTestId("automation-row").filter({ hasText: "Indice a 375" });
  await expect(async () => {
    if ((await item.getAttribute("data-open")) !== "true") await automationHead(item).click();
    await expect(item.getByTestId("sj-more")).toBeVisible({ timeout: 2_000 });
  }).toPass({ timeout: 20_000 });
  await item.getByTestId("sj-more").click();
  await expect(page.getByTestId("sj-delete")).toBeInViewport({ ratio: 1 });
});

test("a tab saved when Automations was a page: the tile is lit, and its X closes it, after a reload too", async ({ page }) => {
  await fakeChannels(page);
  await page.setViewportSize({ width: 1440, height: 900 });
  await resetPaneStore(page.request, ["__automations__"]);
  await goToApp(page);
  await page.reload();
  await expect(page.getByTestId("automations-pane")).toBeVisible({ timeout: 20_000 });
  const tile = page.getByTestId("sidebar-agents");
  await tile.hover();
  await tile.getByRole("button", { name: /Chiudi/ }).click();
  await expect(page.getByTestId("automations-pane")).toHaveCount(0);
});

test("the channels not answering are said in «Now» and on their page", async ({ page }) => {
  await fakeChannels(page, { registry: { ...REGISTRY, health: { ok: false, text: "⚠ WhatsApp scollegato da 2 ore" } } });
  await goToApp(page);
  const pane = await openAgentsPlace(page, "now");
  await expect(pane.getByTestId("now-stopped")).toContainText("WhatsApp scollegato da 2 ore", { timeout: 20_000 });
  await page.screenshot({ path: `${SHOTS}/agents-channels-down-1440.png` });
  await pane.getByTestId("agents-place-channels").click();
  await expect(pane.getByTestId("channels-down")).toContainText("WhatsApp scollegato da 2 ore");
});
