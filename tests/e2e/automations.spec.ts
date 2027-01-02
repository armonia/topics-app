/**
 * AUTOMAZIONI (hub-smistamento, HUBBR-14 and HUBBR-15), in the place of the Cron panel.
 *
 * The row above the Board says «3 da sistemare» (two broken, one waiting on
 * you) and opens the whole view: «Decidi tu» oldest first, the Jarvis jobs
 * with their three commands, Mac read-only, GitHub, PC and the workflows
 * folded into the "other areas" block, the calendar tab. The «+» menu offers no Cron
 * panel. Every command of a Jarvis job reaches Topics' cron routes (faked
 * here with `page.route`, so the real jarvis-channels is never called), a refused run
 * leaves its reason (CRONUI-01) and a run that works marks its row
 * (CRONUI-01b). Votes, notes and silences reach the hub's feedback log and the
 * detail shows them as read back; «Fai sistemare» reaches the hub's `fix`.
 *
 * The hub is a fake (helpers/fake-hub.ts with `automations`) on the port the
 * test server reads; the real :3360 is never touched, the names are
 * placeholders.
 *
 * Mutation: with `withCronJobs` (lib/automations.ts) left out of the rows, the
 * switched-off job and every Jarvis command vanish and «the commands reach
 * the cron routes» is red; with the vote drawn from what was clicked instead of
 * the model read back, «Va bene pressed» is red against a hub that refuses it.
 *
 * The shots are taken in the mockups' workspace (helpers/shot-scene.ts):
 * acme-web and studio-x with their chats in the sidebar, a chat with messages.
 *
 * Video on: the recording is the proof. Screenshots of the built surface go to
 * the test's output (`vero-automazioni-vista-*.png`).
 *
 * @covers HUBBR-14
 * @covers HUBBR-15
 * @covers CRON-01
 * @covers CRONUI-01
 * @covers CRONUI-01b
 */
import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { hermetic } from "./fixtures/hermetic";
import { showPhoneBar } from "./helpers/phone-column";
import { resetPaneStore } from "./helpers/api-fixtures";
import { openMainChat, openSceneInSidebar, seedScene, type Scene } from "./helpers/shot-scene";
import { goToApp } from "./helpers";
import { startFakeHub, type FakeHub } from "./helpers/fake-hub";
import { E2E_BASE, canonicalTmpRoot } from "./helpers/test-server";
import { VIDEO_ON } from "./video-evidence";
import { automationHead, openAgentsPlace, openAutomations, groupBy } from "./helpers/agents-door";
import { recordVideoIfAllowed } from "./helpers/recording";

hermetic(test);
test.use({ video: VIDEO_ON });
test.describe.configure({ mode: "serial", timeout: 150_000 });

const PANE = "automations-pane";
const HOUR = 3_600_000;

async function waitForHub(request: APIRequestContext): Promise<void> {
  await expect.poll(async () => {
    const snap = (await (await request.get(`${E2E_BASE}/api/hub-live`)).json()) as Record<string, { data?: { needsYou?: number } }>;
    return snap.automations?.data?.needsYou ?? -1;
  }, { timeout: 30_000, message: "the live reader never read the fake hub" }).toBe(2);
}

interface CronFake {
  jobs: Array<Record<string, unknown> & { id: string; enabled: boolean }>;
  calls: Array<{ method: string; path: string; body: unknown }>;
  refuseRun: boolean;
}

/** Topics' cron routes, faked in the page: two jobs on, one the hub knows nothing of because it is off. */
async function fakeCron(page: Page): Promise<CronFake> {
  const fake: CronFake = {
    jobs: [
      { id: "job-docs", name: "Indice dei documenti", enabled: true, schedule: { kind: "every", everyMs: HOUR } },
      { id: "job-week", name: "Riepilogo settimanale su Discord", enabled: true, schedule: { kind: "cron", expr: "0 9 * * 1" } },
      { id: "job-mail", name: "Avviso mail importanti", enabled: true, schedule: { kind: "every", everyMs: 60_000 } },
      { id: "job-day", name: "Giornata di lavoro nel calendario", enabled: true },
      { id: "job-brief", name: "Brief del mattino", enabled: true },
      { id: "job-sync", name: "Promemoria e board allineati", enabled: true },
      { id: "job-costs", name: "Costi della settimana", enabled: true },
      { id: "job-old", name: "Vecchio riepilogo dei costi", enabled: false, schedule: { kind: "cron", expr: "0 8 * * 1" } },
    ],
    calls: [],
    refuseRun: false,
  };
  await page.route("**/api/cron/jobs**", async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    const method = req.method();
    const body = req.postDataJSON() as unknown;
    if (method === "GET" && url.pathname === "/api/cron/jobs") {
      return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ jobs: fake.jobs }) });
    }
    fake.calls.push({ method, path: url.pathname, body });
    const id = url.pathname.split("/")[4] ?? "";
    if (method === "POST" && url.pathname.endsWith("/run")) {
      if (fake.refuseRun) return route.fulfill({ status: 502, contentType: "application/json", body: JSON.stringify({ error: "Scheduler error: jarvis-channels not found on PATH" }) });
      return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ok: true }) });
    }
    if (method === "PATCH") {
      fake.jobs = fake.jobs.map((j) => (j.id === id ? { ...j, ...(body as Record<string, unknown>) } : j));
      return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ok: true }) });
    }
    if (method === "DELETE") {
      fake.jobs = fake.jobs.filter((j) => j.id !== id);
      return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ok: true }) });
    }
    return route.fallback();
  });
  return fake;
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

  test("one door above the Board: what waits, what is broken, one list with its commands, the week", async ({ page }, testInfo) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.emulateMedia({ colorScheme: "dark" });
    const cron = await fakeCron(page);
    await goToApp(page);
    await openMainChat(page, scene!);

    const door = page.getByTestId("sidebar-agents");
    await expect(page.getByTestId("sidebar-agents-waiting")).toHaveAttribute("title", /5 da sistemare/, { timeout: 20_000 });
    await expect(page.getByTestId("sidebar-automations")).toHaveCount(0);
    const board = page.getByTestId("sidebar-board-generale");
    if (await board.count()) expect((await door.boundingBox())!.x).toBeLessThan((await board.boundingBox())!.x);

    // An old link to Automations lands on its place, in the one Agents tab.
    await page.evaluate(() => window.dispatchEvent(new CustomEvent("topics:open-utility", { detail: { type: "automations" } })));
    const agents = page.getByTestId("agents-pane");
    await expect(agents).toHaveAttribute("data-place", "automations", { timeout: 20_000 });
    await expect(door).toHaveAttribute("aria-selected", "true");
    // The Cron panel is no longer offered anywhere in the «+» menu.
    await page.getByTestId("new-tab-button").first().click();
    await expect(page.getByTestId("new-tab-create")).toBeVisible();
    await expect(page.getByTestId("new-tab-create-cron")).toHaveCount(0);
    // That field took the place of the page: back to it.
    await page.evaluate(() => window.dispatchEvent(new CustomEvent("topics:open-utility", { detail: { type: "automations" } })));

    // «Now»: the one to decide and the workflow's step wait for you, the broken ones are apart.
    await agents.getByTestId("agents-place-now").click();
    const waits = agents.getByTestId("now-waits");
    const stopped = agents.getByTestId("now-stopped");
    await expect(waits).toContainText("Riepilogo settimanale su Discord", { timeout: 20_000 });
    await expect(stopped).toContainText("Indice dei documenti");
    await expect(stopped).toContainText("Backup");
    // An agent is already on the backup (the hub's queue); the Jarvis job can be run again.
    await expect(stopped.getByTestId("now-row").filter({ hasText: "Backup" })).toContainText("Un agente ci sta già lavorando.");
    await expect(stopped.getByTestId("now-row").filter({ hasText: "Indice dei documenti" }).getByTestId("now-retry")).toBeVisible();
    // A broken app of the computer is never among the problems.
    await expect(stopped).not.toContainText("Darkroom");
    await page.screenshot({ path: testInfo.outputPath("agenti-adesso-1440.png") });

    // The week: by day, never the prompt; a line leads to its row in the list.
    await agents.getByTestId("now-week").click();
    const cal = agents.getByTestId("automations-calendar");
    await expect(cal.getByTestId("automations-calendar-item")).toHaveCount(3);
    await expect(cal.getByTestId("automations-calendar-day").first()).toContainText("Oggi");
    await expect(cal).toContainText("Jarvis · WhatsApp");
    await expect(cal).not.toContainText("PROMPT GREZZO");
    await cal.getByTestId("automations-calendar-toggle").first().click();
    await cal.getByTestId("automations-calendar-open-detail").first().click();
    await expect(agents).toHaveAttribute("data-place", "automations");

    // One list: every system's jobs, the ones that need a look first.
    const pane = page.getByTestId(PANE);
    await groupBy(page, "Per progetto");
    await pane.getByTestId("automations-search").fill("vecchio");
    await expect(row(page, "cron:job-old").getByTestId("automation-toggle")).toHaveAttribute("aria-checked", "false", { timeout: 20_000 });
    await expect(row(page, "cron:job-old").getByTestId("automation-next")).toHaveText("spenta");
    // The hub says nothing of a switched-off job: its schedule comes from jarvis-channels' list.
    await automationHead(row(page, "cron:job-old")).click();
    await expect(page.getByTestId("automation-detail")).toContainText("ogni lunedì alle 8");
    await expect(page.getByTestId("automation-detail-more")).toBeVisible();
    await pane.getByTestId("automations-search").fill("");
    await expect(row(page, "launchd:com.example.darkroom")).toHaveCount(1);
    await expect(row(page, "cron:task-quote")).toHaveCount(0);
    // Mac: read-only, nothing runs or stops a launchd job from here.
    await expect(row(page, "launchd:com.example.backup").getByTestId("automation-readonly")).toHaveCount(1);
    await expect(row(page, "launchd:com.example.backup").getByTestId("automation-last")).toContainText("exit 1");
    await expect(pane).not.toContainText("Vecchio controllo spento");

    // Only what needs a look: the broken, the one to decide and the workflow's step.
    await pane.getByTestId("automations-filter").getByRole("radio", { name: /Da guardare/ }).click();
    expect((await pane.getByTestId("automation-row").evaluateAll((els) => els.map((e) => e.getAttribute("data-key")))).sort()).toEqual(["cron:job-docs", "cron:job-week", "launchd:com.example.backup", "lobster:release"]);
    await pane.getByTestId("automations-filter").getByRole("radio", { name: /Tutte/ }).click();

    // The broken job opened in place: its status, its runs from the hub, the one button that sends an agent.
    await automationHead(row(page, "cron:job-docs")).click();
    const detail = page.getByTestId("automation-detail");
    await expect(detail).toHaveAttribute("data-key", "cron:job-docs");
    await expect(detail.getByTestId("automation-status")).toContainText("Fallisce da 2 giri");
    await expect(detail.getByTestId("automation-run-row")).toHaveCount(4, { timeout: 15_000 });
    await expect(detail.getByTestId("automation-run-row").first()).toContainText("cartella non trovata");
    await expect(detail.getByTestId("automation-fix-go")).toHaveText("Fai sistemare");
    const href = await detail.getByTestId("automation-jarvis").getAttribute("href");
    expect(href).toMatch(/^https:\/\/example\.com\/assistente\/whatsapp\?text=/);
    expect(decodeURIComponent(href!.split("text=")[1])).toContain("(cron:job-docs): Fallisce da 2 giri");
    await page.mouse.move(0, 0);
    await page.screenshot({ path: testInfo.outputPath("vero-automazioni-vista-scuro.png") });
    await page.emulateMedia({ colorScheme: "light" });
    await page.screenshot({ path: testInfo.outputPath("vero-automazioni-vista-chiaro.png") });
    await page.emulateMedia({ colorScheme: "dark" });

    // The three commands reach the cron routes; the run marks its row at once.
    await pane.getByTestId("automations-search").fill("a");
    await automationHead(row(page, "cron:job-mail")).click();
    await row(page, "cron:job-mail").getByTestId("automation-detail-run").click();
    await expect(row(page, "cron:job-mail").getByTestId("automation-last")).toHaveText("eseguita ora");
    await row(page, "cron:job-mail").getByTestId("automation-toggle").click();
    await expect(row(page, "cron:job-mail").getByTestId("automation-toggle")).toHaveAttribute("aria-checked", "false");
    await automationHead(row(page, "cron:job-costs")).click();
    await row(page, "cron:job-costs").getByTestId("automation-detail-more").click();
    await page.getByTestId("automation-detail-remove").click();
    await page.getByRole("dialog").getByRole("button", { name: "Elimina" }).click();
    await expect(row(page, "cron:job-costs")).toHaveCount(0);
    expect(cron.calls).toEqual([
      { method: "POST", path: "/api/cron/jobs/job-mail/run", body: null },
      { method: "PATCH", path: "/api/cron/jobs/job-mail", body: { enabled: false } },
      { method: "DELETE", path: "/api/cron/jobs/job-costs", body: null },
    ]);

    // A refused run says why, in Italian, not the scheduler's English.
    cron.refuseRun = true;
    await automationHead(row(page, "cron:job-brief")).click();
    await row(page, "cron:job-brief").getByTestId("automation-detail-run").click();
    const refusal = pane.getByTestId("automations-refusal");
    await expect(refusal).toHaveText("Esecuzione non partita: il pianificatore di Jarvis non risponde.");
    await expect(refusal).not.toContainText("Scheduler error");
    await expect(row(page, "cron:job-brief").getByTestId("automation-last")).not.toHaveText("eseguita ora");

    // By system: the same rows under the engine that runs them.
    await pane.getByTestId("automations-search").fill("");
    await pane.getByTestId("automations-grouping").click();
    await page.getByRole("option", { name: "Per sistema" }).click();
    await expect(pane.locator('[data-testid="automations-group"][data-group="system:mac"]').getByTestId("automation-row").first()).toBeVisible();
  });

  test("votes, notes, a silence and «Fai sistemare» reach the hub and are read back", async ({ page, request }) => {
    await request.post(`${E2E_BASE}/api/hub/e2e-reset`);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.emulateMedia({ colorScheme: "dark" });
    await fakeCron(page);
    await goToApp(page);
    await openAutomations(page);
    const pane = page.getByTestId(PANE);
    await expect(row(page, "cron:job-docs")).toBeVisible({ timeout: 20_000 });
    await automationHead(row(page, "cron:job-docs")).click();
    const detail = page.getByTestId("automation-detail");

    // «Va bene»: the vote of the model read back, the date it was given.
    await detail.getByTestId("automation-vote-ok").click();
    await expect(detail.getByTestId("automation-vote-ok")).toHaveAttribute("aria-pressed", "true", { timeout: 15_000 });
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

    // «Fai sistemare»: the hub's fix with the key, and where the outcome lands.
    await detail.getByTestId("automation-fix-go").click();
    await expect(detail.getByTestId("automation-fix-said")).toHaveText("Affidata a un agente: l'esito arriva nella Cronologia della campanella.");
    expect(hub!.posts.filter((p) => p.path === "fix")).toEqual([{ path: "fix", key: "cron:job-docs" }]);

    // A workflow: read-only, its runs with the cost read only when asked.
    await pane.getByTestId("automations-search").fill("audit");
    await automationHead(row(page, "workflow:audit-dipendenze")).click();
    await expect(detail).toHaveAttribute("data-key", "workflow:audit-dipendenze");
    await expect(detail.getByTestId("automation-votes")).toHaveCount(0);
    await expect(detail.getByTestId("automation-detail-commands")).toHaveCount(0);
    await detail.getByTestId("automation-run-cost-ask").first().click();
    await expect(detail.getByTestId("automation-run-cost").first()).toHaveText("2 agenti · 0,42% della settimana");
  });

  test("an action that fails says why where it was pressed: «Now» and the agent's page", async ({ page, request }) => {
    await request.post(`${E2E_BASE}/api/hub/e2e-reset`);
    await page.setViewportSize({ width: 1440, height: 900 });
    const cron = await fakeCron(page);
    cron.refuseRun = true;
    const refuse = (error: string) => ({ status: 500, contentType: "application/json", body: JSON.stringify({ error }) });
    await page.route("**/api/hub/fix", (route) => route.fulfill(refuse("il freno tiene ferma la coda")));
    const made = await request.post(`${E2E_BASE}/api/scheduled-jobs`, { data: { name: "Bandi da accendere", createdBy: "external-cli", enabled: false, schedule: { kind: "cron", expr: "0 9 * * *", tz: "UTC" }, action: { kind: "command", argv: ["true"], cwd: "/" } } });
    const { id } = await made.json() as { id: string };
    try {
      await goToApp(page);
      const pane = await openAgentsPlace(page, "now");
      const broken = pane.getByTestId("now-stopped").getByTestId("now-row").filter({ hasText: "Indice dei documenti" });
      await expect(broken).toBeVisible({ timeout: 20_000 });

      await broken.getByTestId("now-fix").click();
      await expect(pane.getByTestId("automations-fix-refusal")).toHaveText("Non partita: il freno tiene ferma la coda");
      await pane.getByTestId("automations-fix-refusal").getByRole("button").click();
      await expect(pane.getByTestId("automations-fix-refusal")).toHaveCount(0);

      await broken.getByTestId("now-retry").click();
      await expect(pane.getByTestId("automations-refusal")).toContainText("Esecuzione non partita");

      const waiting = pane.getByTestId("now-waits").getByTestId("now-row").filter({ hasText: "Bandi da accendere" });
      await page.route(`**/api/scheduled-jobs/${id}`, (route) => route.fulfill(refuse(route.request().method() === "PATCH" ? "non si accende" : "non si toglie")));
      await waiting.getByTestId("now-switch-on").click();
      await expect(pane.getByTestId("sj-error")).toHaveText("non si accende");
      await waiting.getByTestId("now-remove").click();
      await page.getByRole("dialog").getByRole("button", { name: "Elimina" }).click();
      await expect(pane.getByTestId("sj-error")).toHaveText("non si toglie");
      await expect(waiting).toBeVisible();
      await page.screenshot({ path: "test-results/visual-proof/agents-now-refused-1440.png" });

      // Another place starts clean.
      await pane.getByTestId("agents-place-automations").click();
      await expect(pane.getByTestId("sj-error")).toHaveCount(0);

      // A row of the hub is open: it has no place for the error of a Topics job, so the page says it.
      await automationHead(row(page, "cron:job-docs")).click();
      await pane.getByTestId("automation-row").filter({ hasText: "Bandi da accendere" }).getByTestId("automation-toggle").click();
      await expect(pane.getByTestId("sj-error")).toHaveText("non si accende");
    } finally {
      await page.unrouteAll({ behavior: "ignoreErrors" });
      await request.delete(`${E2E_BASE}/api/scheduled-jobs/${id}`);
    }
  });

  test("the list is asked while the page is on screen, and not behind another tab @nightly @webkit-only", async ({ page, request }) => {
    await request.post(`${E2E_BASE}/api/hub/e2e-reset`);
    await fakeCron(page);
    let reads = 0;
    page.on("request", (r) => { if (r.method() === "GET" && new URL(r.url()).pathname === "/api/scheduled-jobs") reads++; });
    await goToApp(page);
    await openAutomations(page);
    await expect.poll(() => reads, { timeout: 20_000 }).toBeGreaterThan(1);
    await page.evaluate(() => window.dispatchEvent(new CustomEvent("topics:open-utility", { detail: { type: "profile" } })));
    await expect(page.getByTestId("agents-pane")).toBeHidden();
    // Two beats of the reading, on the page's own clock: at most the read already on its way comes in.
    const behind = reads;
    await page.evaluate(() => new Promise((done) => setTimeout(done, 9_000)));
    expect(reads).toBeLessThanOrEqual(behind + 1);
    const settled = reads;
    await page.evaluate(() => window.dispatchEvent(new CustomEvent("topics:open-utility", { detail: { type: "agents" } })));
    await expect.poll(() => reads, { timeout: 10_000 }).toBeGreaterThan(settled);
  });

  test("behind another tab the list is told so, and is asked again at once on return", async ({ page, request }) => {
    await request.post(`${E2E_BASE}/api/hub/e2e-reset`);
    await fakeCron(page);
    let reads = 0;
    page.on("request", (r) => { if (r.method() === "GET" && new URL(r.url()).pathname === "/api/scheduled-jobs") reads++; });
    await goToApp(page);
    await openAutomations(page);
    await expect.poll(() => reads, { timeout: 20_000 }).toBeGreaterThan(0);
    await page.evaluate(() => window.dispatchEvent(new CustomEvent("topics:open-utility", { detail: { type: "profile" } })));
    await expect(page.getByTestId("agents-pane")).toBeHidden();
    // The observer that tells the page it is hidden reports after a frame is drawn.
    await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(done, 0)))));
    // The round itself (on screen, none behind) is in `useScheduledJobs.onScreen.test.tsx`. Here the wiring: a page
    // that never learnt it was hidden would wait for its next round, fifteen seconds away, instead of reading now.
    const behind = reads;
    await page.evaluate(() => window.dispatchEvent(new CustomEvent("topics:open-utility", { detail: { type: "agents" } })));
    await expect.poll(() => reads, { timeout: 5_000 }).toBeGreaterThan(behind);
  });

  test("phone, 390 px: one column, the row opens in place, nothing wider than the screen", async ({ browser }, testInfo) => {
    const ctx = await browser.newContext({
      baseURL: E2E_BASE, viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, colorScheme: "dark", locale: "it-IT",
      ...recordVideoIfAllowed({ dir: testInfo.outputPath("phone-video"), size: { width: 390, height: 844 } }),
    });
    const page = await ctx.newPage();
    try {
      await fakeCron(page);
      await page.goto("/");
      await showPhoneBar(page);
      await expect.poll(() => page.evaluate(() => {
        window.dispatchEvent(new CustomEvent("topics:open-utility", { detail: { type: "automations" } }));
        return document.querySelector('[data-testid="automations-pane"]') !== null;
      }), { timeout: 20_000 }).toBe(true);
      const pane = page.getByTestId(PANE);
      await expect(row(page, "cron:job-docs")).toBeVisible({ timeout: 20_000 });
      const widths = await page.evaluate(() => ({
        doc: document.documentElement.scrollWidth,
        pane: document.querySelector<HTMLElement>('[data-testid="automations-pane"]')!.scrollWidth,
      }));
      expect(widths.doc).toBeLessThanOrEqual(390);
      expect(widths.pane).toBeLessThanOrEqual(390);
      // The phone header: the pane's glyph, its name, the bell. The bell opens
      // the «Da guardare» sheet, so it carries that sheet's number, the same as
      // the list's bell, never the automations' own count.
      const bell = page.getByTestId("agents-phone-bell");
      await expect(bell).toBeVisible();
      // The number stays inside the bell's button: above it, the window's edge cut it.
      const chip = (await page.getByTestId("agents-phone-bell-count").boundingBox())!;
      const button = (await bell.boundingBox())!;
      expect(chip.y).toBeGreaterThanOrEqual(button.y);
      expect(chip.x + chip.width).toBeLessThanOrEqual(button.x + button.width + 0.5);
      const bellName = await bell.getAttribute("aria-label");
      expect(bellName).not.toBeNull();
      const listBell = page.getByTestId("inbox-button");
      if (await listBell.count()) expect(await listBell.first().getAttribute("aria-label")).toBe(bellName);
      // The button row at the bottom never covers the view: the pane ends where the row begins.
      const paneBox = (await page.getByTestId("agents-pane").boundingBox())!;
      const barBox = (await page.getByTestId("mobile-chrome-bar").boundingBox())!;
      expect(paneBox.y + paneBox.height).toBeLessThanOrEqual(barBox.y + 1);
      await page.screenshot({ path: testInfo.outputPath("vero-automazioni-vista-telefono.png") });
      await bell.click();
      await expect(page.getByTestId("inbox-panel")).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(page.getByTestId("inbox-panel")).toHaveCount(0);
      await automationHead(row(page, "cron:job-docs")).click();
      const opened = row(page, "cron:job-docs").getByTestId("automation-detail");
      await expect(opened.getByTestId("automation-detail-run")).toBeVisible();
      await page.screenshot({ path: testInfo.outputPath("vero-automazioni-vista-telefono-dettaglio.png") });
      await automationHead(row(page, "cron:job-docs")).click();
      await expect(opened).toHaveCount(0);
    } finally {
      await ctx.close();
    }
  });
});
