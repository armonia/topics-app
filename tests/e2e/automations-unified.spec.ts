/**
 * One panel for everything that starts by itself (change
 * `one-automations-panel`): the three sections, a workflow that stops for
 * the person's ok and is found from the bell and from the Now view, a recurring card
 * edited in the panel without losing its column, and «New automation» for an
 * agent. Then the shots at 375, 768, 1440 and 3440, light and dark (attached to
 * the test; written to `PROOF_DIR` too when it is set).
 *
 * Mutation: without the bell sync the «listed by the bell» step is red; with
 * `answerStep` not advancing the run the second step never shows as done.
 *
 * @covers AUTO-01
 * @covers AUTO-03
 * @covers AUTO-04
 * @covers AUTO-05
 * @covers AUTO-06
 */
import { expect, type Page, type TestInfo } from "@playwright/test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "./fixtures/layout.fixture";
import { hermetic } from "./fixtures/hermetic";
import { goToApp } from "./helpers";
import { createTopic, deleteTopic, resetPaneStore, resetProjectPanes, seedProjectPane } from "./helpers/api-fixtures";
import { projectRow } from "./helpers/project-row";
import { openAddMenuItem } from "./helpers/add-menu";
import { canonicalTmpRoot, removeTmpDir } from "./helpers/file-project";
import { E2E_BASE } from "./helpers/test-server";
import { startFakeHub } from "./helpers/fake-hub";
import { VIDEO_ON } from "./video-evidence";
import { automationHead, openAutomations } from "./helpers/agents-door";
import { setTheme } from "./helpers/chrome-contrast";
import { inboxBell } from "./helpers/phone-home-tools";
import { projectIdForPath } from "../../shared/board";
import RECORDED from "../fixtures/jarvis-cron-list.json";

hermetic(test);
test.use({ video: VIDEO_ON });
test.describe.configure({ mode: "serial", timeout: 150_000 });

const PROJECT_PATH = `${canonicalTmpRoot()}/e2e-automations-${Date.now()}`;
const PROJECT_ID = projectIdForPath(PROJECT_PATH);
const PERSON = { "X-Topics-Action-Origin": "interface" };
const PROOF_DIR = process.env.PROOF_DIR;
let topicId: string | null = null;

async function cleanJobs(page: Page) {
  const { jobs } = await (await page.request.get(`${E2E_BASE}/api/scheduled-jobs`)).json() as { jobs: Array<{ id: string }> };
  for (const job of jobs) await page.request.delete(`${E2E_BASE}/api/scheduled-jobs/${job.id}`, { headers: PERSON });
}

async function createJob(page: Page, name: string, action: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  const response = await page.request.post(`${E2E_BASE}/api/scheduled-jobs`, {
    headers: PERSON,
    data: { name, projectId: null, schedule: { kind: "cron", expr: "0 16 * * 5", tz: "UTC" }, action, deliver: null, ...extra },
  });
  expect(response.ok(), await response.text()).toBe(true);
  return (await response.json() as { id: string }).id;
}

const echo = (word: string) => ({ kind: "command", argv: ["echo", word], cwd: canonicalTmpRoot() });

/** The weekly release: two steps done at once, the publication waiting for the person. */
async function stoppedWorkflow(page: Page) {
  const id = await createJob(page, "Rilascio della settimana", { kind: "workflow", steps: [
    { title: "Prepara le note", action: echo("note pronte") },
    { title: "Build e prove", action: echo("prove passate, pubblico la 2.6?") },
    { title: "Pubblica", ask: true, action: echo("pubblicata") },
    { title: "Avvisa i clienti", action: echo("avvisati") },
  ] });
  expect((await page.request.post(`${E2E_BASE}/api/scheduled-jobs/${id}/run`, { headers: PERSON, data: {} })).ok()).toBe(true);
  await expect.poll(async () => (await (await page.request.get(`${E2E_BASE}/api/scheduled-jobs/${id}`)).json() as { asks: { step: number } | null }).asks?.step, { timeout: 60_000 }).toBe(2);
  return id;
}

async function seed(page: Page) {
  await createJob(page, "Smista la posta dei clienti", { kind: "agent", prompt: "Smista la posta arrivata oggi" }, { schedule: { kind: "cron", expr: "30 8 * * *", tz: "UTC" } });
  await createJob(page, "Copia di sicurezza del database", echo("copia"), { schedule: { kind: "cron", expr: "0 3 * * *", tz: "UTC" } });
  await createJob(page, "Indicizza l'archivio video", echo("indice"), { enabled: false });
  const card = await page.request.post(`${E2E_BASE}/api/boards/${encodeURIComponent(PROJECT_ID)}/scheduled-cards`, {
    headers: PERSON, data: { text: "Controlla le librerie da aggiornare", status: "backlog", labels: ["chore"], cron: "0 9 * * 1", timeZone: "UTC" },
  });
  expect(card.ok(), await card.text()).toBe(true);
}

/** `show` brings back what the shot is of: a width change mounts the view again, folded and with no form. */
async function keep(testInfo: TestInfo, file: string, shot: Buffer) {
  await testInfo.attach(file, { body: shot, contentType: "image/jpeg" });
  if (PROOF_DIR) { mkdirSync(PROOF_DIR, { recursive: true }); writeFileSync(join(PROOF_DIR, file), shot); }
}

async function shots(page: Page, testInfo: TestInfo, name: string, show: () => Promise<void> = async () => {}) {
  for (const width of [375, 768, 1440, 3440]) {
    await page.setViewportSize({ width, height: width === 3440 ? 1440 : 900 });
    for (const dark of [false, true]) {
      await setTheme(page, dark);
      await expect(page.getByTestId("automations-pane")).toBeVisible();
      await show();
      // Nothing of the panel runs past the window.
      expect(await page.getByTestId("automations-pane").evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
      const shot = await page.screenshot({ type: "jpeg", quality: 80, animations: "disabled" });
      const file = `${name}-${width}${dark ? "-dark" : ""}.jpg`;
      await keep(testInfo, file, shot);
    }
  }
  await setTheme(page, false);
  await page.setViewportSize({ width: 1440, height: 900 });
}

test.describe("the one panel of automations", () => {
  test.beforeAll(async ({ request }) => {
    mkdirSync(PROJECT_PATH, { recursive: true });
    writeFileSync(`${PROJECT_PATH}/package.json`, JSON.stringify({ name: "e2e-automations" }));
    topicId = (await createTopic(request, "E2E-Automazioni", { projectPath: PROJECT_PATH })).id;
  });
  test.afterAll(async ({ request }) => {
    if (topicId) await deleteTopic(request, topicId);
    removeTmpDir(PROJECT_PATH);
  });
  test.beforeEach(async ({ page }) => {
    await resetPaneStore(page.request, []);
    await resetProjectPanes(page.request, PROJECT_PATH);
    await cleanJobs(page);
  });
  test.afterEach(async ({ page }) => { await cleanJobs(page); });

  test("a stopped workflow is found from the bell and from Now, and the ok moves it on", async ({ page }, testInfo) => {
    await seed(page);
    await stoppedWorkflow(page);
    await page.setViewportSize({ width: 1440, height: 900 });
    await goToApp(page);

    // The bell lists it with the panel closed, and the click opens that detail.
    await (await inboxBell(page)).click();
    const bellRow = page.getByTestId("inbox-row").filter({ hasText: "Rilascio della settimana · Pubblica" });
    await expect(bellRow).toBeVisible({ timeout: 40_000 });
    // The bell at the four widths: each load shows the same wait.
    for (const width of [375, 768, 1440, 3440]) {
      await page.setViewportSize({ width, height: width === 3440 ? 1440 : 900 });
      await goToApp(page);
      await (await inboxBell(page)).click();
      await expect(bellRow).toBeVisible({ timeout: 40_000 });
      await keep(testInfo, `bell-${width}.jpg`, await page.screenshot({ type: "jpeg", quality: 80, animations: "disabled" }));
    }
    await page.setViewportSize({ width: 1440, height: 900 });
    await goToApp(page);
    await (await inboxBell(page)).click();
    await bellRow.getByTestId("bell-answer").click();
    const pane = page.getByTestId("automations-pane");
    const row = pane.locator('[data-testid="automation-row"][data-kind="workflow"]');
    await expect(row).toHaveAttribute("data-open", "true", { timeout: 20_000 });

    // The three sections, in order, and the card listed with the rest.
    await expect(pane.getByTestId("automations-group")).toHaveCount(3);
    expect(await pane.getByTestId("automations-group").evaluateAll((groups) => groups.map((g) => g.getAttribute("data-group")))).toEqual(["look", "next", "off"]);
    await expect(pane.locator('[data-testid="automation-row"][data-kind="card"]')).toHaveCount(1);

    const steps = row.getByTestId("sj-flow-step");
    await expect(steps).toHaveCount(4);
    expect(await steps.evaluateAll((all) => all.map((s) => s.getAttribute("data-state")))).toEqual(["done", "done", "asking", "todo"]);
    await expect(row.getByTestId("sj-ask-said")).toContainText("pubblico la 2.6?");
    await shots(page, testInfo, "detail", async () => {
      if ((await row.getAttribute("data-open")) !== "true") await automationHead(row).click();
      await expect(row.getByTestId("sj-flow")).toBeVisible();
      await row.scrollIntoViewIfNeeded();
    });
    if ((await row.getAttribute("data-open")) !== "true") await automationHead(row).click();

    // «Now» lists it too.
    await page.getByTestId("agents-place-now").click();
    await expect(page.getByTestId("now-waits")).toContainText("Rilascio della settimana");
    await page.getByTestId("now-waits").getByText("Rilascio della settimana").click();
    await expect(row).toHaveAttribute("data-open", "true");

    await row.getByTestId("sj-approve").click();
    await expect(row.getByTestId("sj-ask")).toHaveCount(0);
    await expect.poll(async () => steps.evaluateAll((all) => all.map((s) => s.getAttribute("data-state"))), { timeout: 60_000 })
      .toEqual(["done", "done", "done", "done"]);
    await expect(row.getByTestId("automation-last")).toHaveAttribute("data-status", "ok", { timeout: 30_000 });
    await shots(page, testInfo, "list");
  });

  test("on in Jarvis reads as on, a failed round is counted, and each says its own words", async ({ page }, testInfo) => {
    const hub = await startFakeHub(undefined, { automations: true });
    try {
      // The recorded answer of the route: off in Topics and running in Jarvis, on in Topics and paused in Jarvis, Jarvis alone.
      const listed = structuredClone(RECORDED.route.jobs) as Array<Record<string, unknown> & { id: string; name: string }>;
      const [{ id: sitesId, name: sites }, { id: eveningId, name: evening }, { name: morning }] = listed as [typeof listed[0], typeof listed[0], typeof listed[0]];
      await createJob(page, sites, echo("siti"), { id: sitesId, enabled: false });
      await createJob(page, evening, echo("sera"), { id: eveningId, schedule: { kind: "cron", expr: "30 20 * * *", tz: "Europe/Rome" } });
      let jarvis: "ok" | "older" | "down" = "ok";
      // The list of Jarvis is held back until the case lets it through.
      let answerList!: () => void;
      const listAnswers = new Promise<void>((resolve) => { answerList = resolve; });
      // Only the importer writes this author, and the case has no way to run it: said on the way to the page.
      await page.route((url) => url.pathname === "/api/scheduled-jobs", async (route) => {
        if (route.request().method() !== "GET") return route.fallback();
        const response = await route.fetch();
        // A list the page already holds comes back as 304 with no body.
        if (response.status() === 304) return route.fulfill({ response });
        const body = await response.json() as { jobs: Array<{ id: string; createdBy: string }> };
        for (const job of body.jobs) if (job.id === sitesId || job.id === eveningId) job.createdBy = "importer";
        await route.fulfill({ response, json: body });
      });
      const patched: unknown[] = [];
      await page.route("**/api/cron/jobs**", async (route) => {
        const request = route.request();
        if (request.method() === "PATCH") {
          patched.push([new URL(request.url()).pathname, request.postDataJSON()]);
          // As jarvis-channels does: the definition is paused, the copy in Topics was off already.
          listed[0]!.engineEnabled = (request.postDataJSON() as { enabled: boolean }).enabled;
          return route.fulfill({ json: { ok: true } });
        }
        await listAnswers;
        if (jarvis === "down") return route.fulfill({ status: 502, json: { jobs: [], warning: "Scheduler error: down" } });
        // An older jarvis-channels does not say whether it runs a job itself.
        return route.fulfill({ json: { jobs: jarvis === "older" ? listed.map((j) => ({ ...j, engineEnabled: null })) : listed } });
      });
      const failed = await createJob(page, "Copia di sicurezza del database", { kind: "command", argv: ["false"], cwd: canonicalTmpRoot() });
      expect((await page.request.post(`${E2E_BASE}/api/scheduled-jobs/${failed}/run`, { headers: PERSON, data: {} })).ok()).toBe(true);
      await stoppedWorkflow(page);

      // Before Jarvis has answered, the off copy of Topics cannot be switched on, and the row says why.
      await page.setViewportSize({ width: 1440, height: 900 });
      await goToApp(page);
      const early = await openAutomations(page);
      const copy = early.getByTestId("automation-row").filter({ hasText: sites });
      for (const width of [375, 1440]) {
        await page.setViewportSize({ width, height: 2400 });
        for (const dark of [false, true]) {
          await setTheme(page, dark);
          await expect(async () => {
            for (const more of await early.getByTestId("automations-more").all()) if (await more.getAttribute("aria-expanded") === "false") await more.click({ timeout: 2_000 });
            await expect(copy.getByTestId("automation-toggle")).toBeDisabled({ timeout: 2_000 });
            await expect(copy.getByTestId("automation-warn")).toContainText("Manca l’elenco di Jarvis", { timeout: 2_000 });
            expect(await copy.getByTestId("automation-warn").evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
          }).toPass({ timeout: 30_000 });
          await keep(testInfo, `states-held-${width}${dark ? "-dark" : ""}.jpg`, await page.screenshot({ type: "jpeg", quality: 80, animations: "disabled" }));
        }
      }
      await setTheme(page, false);
      answerList();

      await page.setViewportSize({ width: 1440, height: 900 });
      await goToApp(page);
      await (await inboxBell(page)).click();
      const rows = page.getByTestId("inbox-row");
      const broken = rows.filter({ hasText: "Copia di sicurezza del database" });
      await expect(broken).toContainText("Ultimo giro fallito", { timeout: 60_000 });
      await expect(rows.filter({ hasText: "Rilascio della settimana · Pubblica" })).toContainText("Si è fermata su un passo: va avanti?");
      for (const width of [375, 1440]) {
        await page.setViewportSize({ width, height: 900 });
        for (const dark of [false, true]) {
          await goToApp(page);
          await setTheme(page, dark);
          await (await inboxBell(page)).click();
          await expect(broken).toBeVisible({ timeout: 40_000 });
          await keep(testInfo, `states-bell-${width}${dark ? "-dark" : ""}.jpg`, await page.screenshot({ type: "jpeg", quality: 80, animations: "disabled" }));
        }
      }

      await page.setViewportSize({ width: 1440, height: 900 });
      await setTheme(page, false);
      await goToApp(page);
      const pane = await openAutomations(page);
      const row = pane.getByTestId("automation-row").filter({ hasText: sites });
      // The fake hub brings its own automations: the shots keep the three of this case in sight.
      // A change of width mounts the view again, with its long groups folded: opened until the row is there.
      const show = () => expect(async () => {
        await expect(pane).toBeVisible({ timeout: 2_000 });
        for (const more of await pane.getByTestId("automations-more").all()) if (await more.getAttribute("aria-expanded") === "false") await more.click({ timeout: 2_000 });
        await expect(row).toHaveCount(1, { timeout: 2_000 });
      }).toPass({ timeout: 30_000 });
      await show();
      await expect(row).toHaveCount(1);
      await expect(pane.getByTestId("automation-row").filter({ hasText: "Copia di sicurezza del database" })).toHaveAttribute("data-level", "rotto");
      await expect(row).toHaveAttribute("data-enabled", "true", { timeout: 20_000 });
      for (const width of [375, 1440]) {
        // Tall enough for the three in one shot: the waiting and the failed on top, the Jarvis one further down.
        await page.setViewportSize({ width, height: 2400 });
        for (const dark of [false, true]) {
          await setTheme(page, dark);
          // The view can mount again after the change of size: the shot counts only if the row is still there after it.
          let shot: Buffer | null = null;
          await expect(async () => {
            await show();
            shot = await page.screenshot({ type: "jpeg", quality: 80, animations: "disabled" });
            await expect(row).toHaveAttribute("data-enabled", "true", { timeout: 1_000 });
          }).toPass({ timeout: 40_000 });
          expect(await pane.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
          await keep(testInfo, `states-list-${width}${dark ? "-dark" : ""}.jpg`, shot!);
        }
      }
      await setTheme(page, false);
      await page.setViewportSize({ width: 1440, height: 900 });
      await show();
      // On in Topics and paused in Jarvis is on, once; what Jarvis alone knows has its own state. All can be switched.
      const byName = (name: string) => pane.getByTestId("automation-row").filter({ hasText: name });
      await expect(byName(evening)).toHaveAttribute("data-enabled", "true");
      await expect(byName(evening)).toHaveAttribute("data-level", "va");
      await expect(byName(morning)).toHaveAttribute("data-enabled", "false");
      for (const name of [sites, evening, morning]) {
        await expect(byName(name).getByTestId("automation-toggle")).toBeEnabled();
        await expect(byName(name).getByTestId("automation-warn")).toHaveCount(0);
      }
      // The one switch is Jarvis own: the Topics copy never comes on.
      await row.getByTestId("automation-toggle").click();
      await expect(row).toHaveAttribute("data-enabled", "false");
      expect(patched).toEqual([[`/api/cron/jobs/${sitesId}`, { enabled: false }]]);
      expect(await (await page.request.get(`${E2E_BASE}/api/scheduled-jobs/${sitesId}`)).json()).toMatchObject({ enabled: false });

      // An older jarvis-channels: the state is not guessed, the switch is held and the row says why.
      jarvis = "older";
      await goToApp(page);
      await openAutomations(page);
      await show();
      await expect(row).toHaveAttribute("data-enabled", "unknown");
      await expect(row.getByTestId("automation-toggle")).toHaveAttribute("aria-checked", "mixed");
      for (const name of [sites, evening]) {
        await expect(byName(name).getByTestId("automation-toggle")).toBeDisabled();
        await expect(byName(name).getByTestId("automation-warn")).toContainText("Jarvis non dice se la esegue");
      }
      await expect(byName(morning).getByTestId("automation-toggle")).toBeEnabled();
      await keep(testInfo, "states-older-1440.jpg", await page.screenshot({ type: "jpeg", quality: 80, animations: "disabled" }));

      // Only the list of Jarvis is missing: it is asked for again from its own notice.
      jarvis = "down";
      await goToApp(page);
      await openAutomations(page);
      await expect(pane.getByTestId("automations-gateway-down")).toBeVisible({ timeout: 20_000 });
      jarvis = "ok";
      await pane.getByTestId("automations-gateway-retry").click();
      await expect(pane.getByTestId("automations-gateway-down")).toHaveCount(0);
    } finally {
      await hub.close();
    }
  });

  test("a recurring card is edited here and keeps its column and labels; a new one is an agent's", async ({ page }, testInfo) => {
    await seed(page);
    await page.setViewportSize({ width: 1440, height: 900 });
    await goToApp(page);
    const pane = await openAutomations(page);
    const card = pane.locator('[data-testid="automation-row"][data-kind="card"]');
    await automationHead(card).click();
    await card.getByTestId("sj-edit").click();
    await card.getByTestId("sj-name-input").locator("input").fill("Controlla le librerie");
    await card.getByTestId("sj-save").click();
    await expect(card.getByTestId("automation-name")).toHaveText("Controlla le librerie");
    const { schedules } = await (await page.request.get(`${E2E_BASE}/api/boards/${encodeURIComponent(PROJECT_ID)}/scheduled-cards`)).json() as { schedules: Array<Record<string, unknown>> };
    expect(schedules).toMatchObject([{ text: "Controlla le librerie", status: "backlog", labels: ["chore"], cron: "0 9 * * 1", enabled: true }]);

    await pane.getByTestId("sj-new").click();
    const form = pane.getByTestId("sj-form");
    await form.getByTestId("sj-name-input").locator("input").fill("Riepilogo del mese");
    await form.getByTestId("sj-prompt").locator("textarea").fill("Riassumi i consumi del mese");
    await expect(form.getByTestId("sj-preview-item")).toHaveCount(3);
    await form.getByTestId("sj-what-workflow").click();
    await expect(form.getByTestId("sj-step")).toHaveCount(2);
    await form.getByTestId("sj-what-agent").click();
    await form.getByTestId("sj-save").click();
    await expect(pane.locator('[data-testid="automation-row"][data-kind="agent"]').filter({ hasText: "Riepilogo del mese" })).toHaveCount(1);

    await shots(page, testInfo, "new", async () => {
      if (await form.count() === 0) await pane.getByTestId("sj-new").click();
      await form.getByTestId("sj-what-workflow").click();
      await form.getByTestId("sj-name-input").locator("input").fill("Rilascio del venerdì");
      const [first, second] = [form.getByTestId("sj-step").nth(0), form.getByTestId("sj-step").nth(1)];
      await first.getByTestId("sj-step-title").locator("input").fill("Prepara le note");
      await first.getByTestId("sj-step-text").locator("textarea").fill("Scrivi le note della versione");
      await second.getByTestId("sj-step-title").locator("input").fill("Pubblica");
      await second.getByTestId("sj-step-kind").getByRole("radio", { name: "Script" }).click();
      await second.getByTestId("sj-step-text").locator("input").fill("sh publish.sh");
      const ask = second.getByRole("checkbox");
      if (!(await ask.isChecked())) await second.getByTestId("sj-step-ask").getByText("serve il mio ok").click();
      await form.scrollIntoViewIfNeeded();
    });
  });

  test("the board has no door of its own to the recurrences", async ({ page }, testInfo) => {
    await seedProjectPane(page.request, PROJECT_PATH);
    for (const width of [1440, 375, 768, 3440]) {
      await page.setViewportSize({ width, height: width === 3440 ? 1440 : 900 });
      await page.goto("/");
      if (width === 1440) {
        const projects = page.getByRole("button", { name: /sezione Progetti/ });
        if (await projects.count()) if (await projects.getAttribute("aria-expanded") === "false") await projects.click();
        await projectRow(page, /e2e-automations/).click();
        await expect(page.getByTestId("project-window")).toBeVisible({ timeout: 10_000 });
        await (await openAddMenuItem(page, "new-tab-create-kanban")).click();
      }
      await expect(page.getByTestId("kanban-board")).toBeVisible({ timeout: 20_000 });
      await expect(page.getByTestId("scheduled-cards-open")).toHaveCount(0);
      await keep(testInfo, `board-${width}.jpg`, await page.screenshot({ type: "jpeg", quality: 80, animations: "disabled" }));
    }
  });
});
