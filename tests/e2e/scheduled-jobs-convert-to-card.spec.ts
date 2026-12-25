/**
 * An agent job is turned into a recurring card from the Automations panel: the row offers the
 * action, asks for the destination board, converts only on confirm, then shows the job as a
 * recurring card. A command job never offers the action.
 *
 * Mutation: with the button always hidden «offers the action» is red; with the confirm not calling
 * the server the row never turns into a card and «shows the job as a recurring card» is red.
 *
 * @covers SCHED-13
 */
import { expect, type Page } from "@playwright/test";
import { mkdirSync, writeFileSync } from "node:fs";
import { test } from "./fixtures/layout.fixture";
import { hermetic } from "./fixtures/hermetic";
import { goToApp } from "./helpers";
import { createTopic, deleteTopic, resetPaneStore } from "./helpers/api-fixtures";
import { canonicalTmpRoot, removeTmpDir } from "./helpers/file-project";
import { E2E_BASE } from "./helpers/test-server";
import { VIDEO_ON } from "./video-evidence";
import { automationHead, openAutomations } from "./helpers/agents-door";

hermetic(test);
test.use({ video: VIDEO_ON });
test.describe.configure({ mode: "serial", timeout: 120_000 });

const PROJECT_PATH = `${canonicalTmpRoot()}/e2e-convert-to-card-${Date.now()}`;
const BOARD_NAME = "e2e-convert-to-card";
let topicId: string | null = null;
let registeredProjectId: string | null = null;

async function cleanJobs(page: Page) {
  const { jobs } = await (await page.request.get(`${E2E_BASE}/api/scheduled-jobs`)).json() as { jobs: Array<{ id: string }> };
  for (const job of jobs) await page.request.delete(`${E2E_BASE}/api/scheduled-jobs/${job.id}`, { headers: { "X-Topics-Action-Origin": "interface" } });
}

async function createJob(page: Page, name: string, action: Record<string, unknown>) {
  const response = await page.request.post(`${E2E_BASE}/api/scheduled-jobs`, {
    headers: { "X-Topics-Action-Origin": "interface" },
    data: { name, projectId: null, schedule: { kind: "cron", expr: "0 9 * * 1", tz: "UTC" }, action, deliver: null, enabled: false },
  });
  expect(response.ok(), await response.text()).toBe(true);
}

test.describe("convert an agent job to a recurring card", () => {
  test.beforeAll(async ({ request }) => {
    mkdirSync(PROJECT_PATH, { recursive: true });
    writeFileSync(`${PROJECT_PATH}/package.json`, JSON.stringify({ name: BOARD_NAME }));
    // The server converts only onto a registered project: a bare directory is listed but refused.
    const registered = await request.post(`${E2E_BASE}/api/projects`, { data: { name: BOARD_NAME, path: PROJECT_PATH } });
    expect(registered.ok(), await registered.text()).toBe(true);
    registeredProjectId = ((await registered.json()) as { id: string }).id;
    topicId = (await createTopic(request, "E2E-Convert-to-card", { projectPath: PROJECT_PATH })).id;
  });
  test.afterAll(async ({ request }) => {
    if (topicId) await deleteTopic(request, topicId);
    if (registeredProjectId) await request.delete(`${E2E_BASE}/api/projects/${registeredProjectId}`);
    removeTmpDir(PROJECT_PATH);
  });
  test.beforeEach(async ({ page }) => {
    await resetPaneStore(page.request, []);
    await cleanJobs(page);
  });
  test.afterEach(async ({ page }) => { await cleanJobs(page); });

  test("pick a board, confirm, the row becomes a recurring card", async ({ page }) => {
    await createJob(page, "Rassegna del lunedì", { kind: "agent", prompt: "Riassumi le novità della settimana" });
    await createJob(page, "Pulizia", { kind: "command", argv: ["echo", "ciao"], cwd: canonicalTmpRoot() });
    await page.setViewportSize({ width: 1440, height: 900 });
    await goToApp(page);
    await openAutomations(page);
    const section = page.getByTestId("automations-pane");
    const agentRow = section.locator('[data-testid="automation-row"][data-kind="agent"]');
    await expect(agentRow).toHaveCount(1, { timeout: 20_000 });

    // A command job never offers the conversion.
    const commandRow = section.locator('[data-testid="automation-row"][data-kind="command"]');
    await automationHead(commandRow).click();
    await expect(commandRow.getByTestId("sj-run")).toBeVisible();
    await expect(commandRow.getByTestId("sj-convert")).toHaveCount(0);

    // Offers the action; nothing is asked of the server until the person confirms.
    await automationHead(agentRow).click();
    await agentRow.getByTestId("sj-convert").click();
    const form = agentRow.getByTestId("sj-convert-form");
    await expect(form).toBeVisible();
    await expect(form.getByTestId("sj-convert-confirm").locator("button")).toBeDisabled();

    await form.getByTestId("sj-convert-board").click();
    await page.getByRole("option", { name: BOARD_NAME, exact: true }).click();
    await form.getByTestId("sj-convert-confirm").click();

    // The same job is now a recurring card, with no further conversion on offer.
    const cardRow = section.locator('[data-testid="automation-row"][data-kind="card"]');
    await expect(cardRow).toHaveCount(1, { timeout: 15_000 });
    await expect(cardRow.getByTestId("automation-name")).toHaveText("Rassegna del lunedì");
    await expect(cardRow).toContainText("Card ricorrente");
    await expect(cardRow.getByTestId("sj-convert")).toHaveCount(0);
    await expect(section.locator('[data-testid="automation-row"][data-kind="agent"]')).toHaveCount(0);
  });
});
