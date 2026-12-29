/**
 * Jobs and channels with no project, from the Automations view: the line says
 * how many name theirs, nothing is written before the confirm, an unticked row
 * stays proposed, a refused one is not proposed again, undo takes the links
 * back. The channel service is a made-up file in the isolated home.
 *
 * Video on: the recording is the proof.
 *
 * @covers PROJECT-LINKS-02
 */
import { expect, type Page } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { test } from "./fixtures/layout.fixture";
import { hermetic } from "./fixtures/hermetic";
import { goToApp } from "./helpers";
import { resetPaneStore } from "./helpers/api-fixtures";
import { canonicalTmpRoot, removeTmpDir } from "./helpers/file-project";
import { E2E_BASE, E2E_HOME } from "./helpers/test-server";
import { VIDEO_ON } from "./video-evidence";
import { openAutomations, groupBy } from "./helpers/agents-door";

hermetic(test);
test.use({ video: VIDEO_ON });
test.describe.configure({ mode: "serial", timeout: 120_000 });

// Uploaded by the CI as `visual-proof-shots-<shard>`: the design-system gate wants them.
const SHOTS = "test-results/visual-proof";
const AXE_PATH = resolve(__dirname, "../../node_modules/axe-core/axe.min.js");
const CHANNELS_DB = join(E2E_HOME, "Library", "Application Support", "jarvis-channels", "channels.sqlite");
const ROOT = `${canonicalTmpRoot()}/e2e-project-links-${Date.now()}`;
const PROJECTS = ["Atlante", "Bussola"];
const projectIds = new Map<string, string>();

const JOBS = ["Atlante: copia notturna", "Report di Bussola", "Meteo del mattino"];

interface JobView { id: string; name: string; projectId: string | null }
const jobsOf = async (page: Page) => (await (await page.request.get(`${E2E_BASE}/api/scheduled-jobs`)).json() as { jobs: JobView[] }).jobs;
const placed = async (page: Page) => (await jobsOf(page)).filter((job) => job.projectId).map((job) => job.name).sort();
const channelsOf = async (page: Page, name: string) =>
  (await (await page.request.get(`${E2E_BASE}/api/projects`)).json() as { projects: Array<{ id: string; channelChats: string[] }> })
    .projects.find((project) => project.id === projectIds.get(name))!.channelChats;

async function cleanJobs(page: Page) {
  for (const job of await jobsOf(page)) await page.request.delete(`${E2E_BASE}/api/scheduled-jobs/${job.id}`, { headers: { "X-Topics-Action-Origin": "interface" } });
}

async function openPanel(page: Page) {
  await goToApp(page);
  await openAutomations(page);
  await groupBy(page, "Per progetto");
  const panel = page.getByTestId("automations-pane").getByTestId("project-links");
  await expect(panel).toBeVisible({ timeout: 20_000 });
  return panel;
}

test.beforeAll(async ({ request }) => {
  mkdirSync(dirname(CHANNELS_DB), { recursive: true });
  const turn = (id: number, chat: string, title: string) =>
    `INSERT INTO turns (id, channel, chat, thread, chat_type, meta) VALUES (${id}, 'discord', '${chat}', NULL, 'group', '${JSON.stringify({ chat_title: title })}');`;
  execFileSync("sqlite3", [CHANNELS_DB,
    `DROP TABLE IF EXISTS turns; CREATE TABLE turns (id INTEGER PRIMARY KEY, channel TEXT, chat TEXT, thread TEXT, chat_type TEXT, meta TEXT, text TEXT, state TEXT, created INTEGER, updated INTEGER);
     ${turn(1, "700", "#atlante-lancio")} ${turn(2, "701", "#generale")}`]);
  for (const name of PROJECTS) {
    const path = `${ROOT}/${name.toLowerCase()}`;
    mkdirSync(path, { recursive: true });
    const response = await request.post(`${E2E_BASE}/api/projects`, { data: { name, slug: `${name.toLowerCase()}-${Date.now()}`, path } });
    expect(response.ok(), await response.text()).toBe(true);
    projectIds.set(name, (await response.json() as { id: string }).id);
  }
});

test.afterAll(async ({ request }) => {
  for (const id of projectIds.values()) await request.delete(`${E2E_BASE}/api/projects/${id}`).catch(() => {});
  execFileSync("sqlite3", [CHANNELS_DB, "DELETE FROM turns;"]);
  removeTmpDir(ROOT);
});

test.beforeEach(async ({ page }) => {
  await resetPaneStore(page.request, []);
  await cleanJobs(page);
  // A channel linked by the test before is no proposal any more.
  for (const id of projectIds.values()) {
    const response = await page.request.patch(`${E2E_BASE}/api/projects/${id}`, { data: { channelChats: [] }, headers: { "X-Topics-Action-Origin": "interface" } });
    expect(response.ok(), await response.text()).toBe(true);
  }
  for (const name of JOBS) {
    const response = await page.request.post(`${E2E_BASE}/api/scheduled-jobs`, {
      headers: { "X-Topics-Action-Origin": "interface" },
      data: { name, enabled: false, schedule: { kind: "cron", expr: "0 9 * * *", tz: "UTC" }, action: { kind: "command", argv: ["true"], cwd: "/" } },
    });
    expect(response.ok(), await response.text()).toBe(true);
  }
});
test.afterEach(async ({ page }) => { await cleanJobs(page); });

test("the proposals are confirmed by the person, one unticked, and undo takes them back", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const panel = await openPanel(page);
  await expect(panel.getByTestId("pl-summary")).toHaveText("2 automazioni e 1 canale da mettere nel loro progetto");
  await panel.getByTestId("pl-open").click();
  const proposed = panel.getByTestId("pl-proposed").getByTestId("pl-row");
  await expect(proposed).toHaveCount(3);
  await expect(panel.getByTestId("pl-rest")).toHaveCount(0);
  // Opening and looking has written nothing.
  expect(await placed(page)).toEqual([]);

  // 320 too: the words must fold whatever the font, and Linux draws them wider than a Mac.
  for (const width of [768, 375, 320, 3440, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    if (width < 768) await expect(page.locator('[aria-label="Topics sidebar"]')).not.toBeInViewport();
    // The phone layout mounts the view again, folded.
    await expect(async () => {
      if ((await panel.getByTestId("pl-open").getAttribute("aria-expanded")) === "false") await panel.getByTestId("pl-open").click();
      await expect(proposed).toHaveCount(3, { timeout: 1_000 });
    }).toPass({ timeout: 20_000 });
    expect(await panel.evaluate((el) => el.scrollWidth <= el.clientWidth), `no overflow at ${width}`).toBe(true);
    await page.screenshot({ path: `${SHOTS}/project-links-${width}.png` });
  }
  await page.addScriptTag({ path: AXE_PATH });
  const violations = await page.evaluate(async () => {
    const axe = (window as unknown as { axe: { run: (c: unknown, o: unknown) => Promise<{ violations: Array<{ id: string; help: string }> }> } }).axe;
    return (await axe.run({ include: [['[data-testid="project-links"]']] }, { resultTypes: ["violations"] })).violations.map((v) => `${v.id}: ${v.help}`);
  });
  expect(violations).toEqual([]);

  // The view mounted again at the phone widths, so the list is by state again.
  await groupBy(page, "Per progetto");
  await expect(async () => {
    if ((await panel.getByTestId("pl-open").getAttribute("aria-expanded")) === "false") await panel.getByTestId("pl-open").click();
    await expect(proposed).toHaveCount(3, { timeout: 1_000 });
  }).toPass({ timeout: 20_000 });
  await proposed.filter({ hasText: "Report di Bussola" }).getByTestId("pl-tick").locator("label").click();
  await expect(panel.getByTestId("pl-confirm")).toHaveText("Metti 2 nei progetti");
  await panel.getByTestId("pl-confirm").click();
  await expect(panel.getByTestId("pl-summary")).toHaveText("1 automazione da mettere nel suo progetto");
  expect(await placed(page)).toEqual(["Atlante: copia notturna"]);
  expect(await channelsOf(page, "Atlante")).toEqual(["700"]);
  await expect(page.locator('[data-testid="automations-group"][data-group="name:Atlante"]')).toContainText("copia notturna");
  await page.screenshot({ path: `${SHOTS}/project-links-done-1440.png` });

  await page.getByRole("button", { name: "Annulla", exact: true }).click();
  await expect(panel.getByTestId("pl-summary")).toHaveText("2 automazioni e 1 canale da mettere nel loro progetto");
  expect(await placed(page)).toEqual([]);
  expect(await channelsOf(page, "Atlante")).toEqual([]);
});

test("a refused proposal is not made again, and the rest is placed by hand", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  let panel = await openPanel(page);
  await panel.getByTestId("pl-open").click();
  await panel.getByRole("button", { name: "Non è di questo progetto: Report di Bussola" }).click();
  await expect(panel.getByTestId("pl-summary")).toHaveText("1 automazione e 1 canale da mettere nel loro progetto");
  await page.reload();
  panel = await openPanel(page);
  await panel.getByTestId("pl-open").click();
  await expect(panel.getByTestId("pl-proposed").getByTestId("pl-row")).toHaveCount(2);

  await panel.getByTestId("pl-rest-toggle").click();
  const weather = panel.getByTestId("pl-rest").getByTestId("pl-row").filter({ hasText: "Meteo del mattino" });
  await weather.getByTestId("pl-project").click();
  await page.getByRole("option", { name: "Bussola", exact: true }).click();
  await expect(panel.getByTestId("pl-confirm")).toHaveText("Metti 3 nei progetti");
  await panel.getByTestId("pl-confirm").click();
  // Nothing is proposed any more: what is left is chosen from the heading of its own group.
  const none = page.getByTestId("automations-pane").locator('[data-testid="automations-group"][data-group="none"]');
  await expect(none.getByTestId("pl-open")).toHaveText("Scegli");
  await none.getByTestId("pl-open").click();
  await expect(none.getByTestId("project-links").getByTestId("pl-row")).toHaveCount(2);
  expect(await placed(page)).toEqual(["Atlante: copia notturna", "Meteo del mattino"]);
});

test("48 proposals: the confirm button stays in sight, and a phone reads every name whole", async ({ page }) => {
  await cleanJobs(page);
  await Promise.all(Array.from({ length: 48 }, async (_, i) => {
    const response = await page.request.post(`${E2E_BASE}/api/scheduled-jobs`, {
      headers: { "X-Topics-Action-Origin": "interface" },
      data: { name: `Atlante: controllo settimanale delle pagine pubblicate numero ${i + 1}`, enabled: false, schedule: { kind: "cron", expr: "0 9 * * *", tz: "UTC" }, action: { kind: "command", argv: ["true"], cwd: "/" } },
    });
    expect(response.ok(), await response.text()).toBe(true);
  }));
  await page.setViewportSize({ width: 1440, height: 900 });
  const panel = await openPanel(page);
  await panel.getByTestId("pl-open").click();
  const names = panel.getByTestId("pl-proposed").getByTestId("pl-row").getByTestId("pl-name");
  const confirm = panel.getByTestId("pl-confirm");
  await expect(names).toHaveCount(49);
  await expect(confirm).toBeInViewport({ ratio: 1 });
  // Nothing of the list shows under the bar.
  const footEnd = () => panel.getByTestId("pl-foot").evaluate((el) => Math.round(window.innerHeight - el.getBoundingClientRect().bottom));
  expect(await footEnd()).toBeLessThanOrEqual(1);
  expect(await footEnd()).toBeGreaterThanOrEqual(-1);
  await page.screenshot({ path: `${SHOTS}/project-links-48-1440.png` });

  await page.setViewportSize({ width: 375, height: 800 });
  // The phone layout mounts the view again, folded.
  await expect(async () => {
    if ((await panel.getByTestId("pl-open").getAttribute("aria-expanded")) === "false") await panel.getByTestId("pl-open").click();
    await expect(names).toHaveCount(49, { timeout: 1_000 });
  }).toPass({ timeout: 20_000 });
  await expect(confirm).toBeInViewport({ ratio: 1 });
  expect(await names.evaluateAll((els) => els.filter((el) => el.scrollWidth > el.clientWidth).length), "names cut at 375").toBe(0);
  await page.screenshot({ path: `${SHOTS}/project-links-48-375.png` });
  // Half way down the list the button is still there.
  await names.nth(24).scrollIntoViewIfNeeded();
  await expect(confirm).toBeInViewport({ ratio: 1 });
});
