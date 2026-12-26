import { mkdirSync } from "fs";
import { join } from "path";
import { expect } from "@playwright/test";
import { test } from "./fixtures/chat.fixture";
import { goToApp } from "./helpers";
import { createTopic, deleteTopic, resetPaneStore } from "./helpers/api-fixtures";
import { canonicalTmpDir, removeTmpDir } from "./helpers/file-project";
import { seedMessage } from "./helpers/seed-messages";
import { E2E_BASE } from "./helpers/test-server";
import { hermetic } from "./fixtures/hermetic";

hermetic(test);

/**
 * "An option that switches jobs on names them before the click, and the click switches them on"
 * (SCHED-16). The server side of the refusals is in server/routes/chat-job-enable.test.ts.
 */

const API = `${E2E_BASE}/api`;
// The folder name is what the screens show as the project: unique above it, readable itself.
const SCRATCH = canonicalTmpDir("e2e-ask-enables");
const REPO = join(SCRATCH, "weekly-reports");
const PERSON = { "X-Topics-Action-Origin": "interface" };
const JOB = "Morning report";

test.describe("Scheduled jobs switched on from a chat question", () => {
  let topicId = "";
  let jobId = "";
  let sessionKey = "";

  test.beforeAll(async ({ request }) => {
    mkdirSync(REPO, { recursive: true });
    topicId = (await createTopic(request, "Report schedule", { projectPath: REPO })).id;
    const { topics } = (await (await request.get(`${API}/topics`)).json()) as { topics: Record<string, { id: string; sessionKey: string }> };
    sessionKey = Object.values(topics).find((t) => t.id === topicId)?.sessionKey ?? "";
  });

  test.afterAll(async ({ request }) => {
    if (jobId) await request.delete(`${API}/scheduled-jobs/${jobId}`, { headers: PERSON });
    if (topicId) await deleteTopic(request, topicId);
    removeTmpDir(SCRATCH);
  });

  test("name, time and recipient under the option; the click switches the job on", async ({ page, chatPage, request }) => {
    test.info().annotations.push({ type: "spec", description: "SCHED-16" });
    await resetPaneStore(request, [topicId]);
    const made = await request.post(`${API}/scheduled-jobs`, {
      headers: PERSON,
      data: { name: JOB, enabled: false, schedule: { kind: "cron", expr: "0 9 * * *", tz: "UTC" }, action: { kind: "command", argv: ["echo", "report ready"], cwd: REPO } },
    });
    expect(made.ok()).toBe(true);
    jobId = ((await made.json()) as { id: string }).id;

    const toolCallId = "toolu_ask_enables";
    const questions = [{ question: "Switch the report on?", header: "Jobs", options: [{ label: "Switch it on", enable_job_ids: [jobId] }, { label: "Not now" }], multiSelect: false }];
    await seedMessage(request, {
      sessionKey,
      role: "assistant",
      content: "The job is ready.",
      toolCalls: [{ id: toolCallId, name: "mcp__topics__ask_user_question", args: { questions }, status: "waiting_for_input", startedAt: Date.now(), userInputSchema: { kind: "questions", questions } }],
    });

    await goToApp(page);
    await page.goto(`/topic/${topicId}`);
    await chatPage.messageInput.waitFor({ state: "visible", timeout: 15_000 });

    const form = page.locator(`[data-testid="tool-input-form-${toolCallId}"]`);
    const row = form.getByTestId("ask-enables-job");
    await expect(row).toHaveAttribute("data-verdict", "switchable", { timeout: 15_000 });
    await expect(row).toContainText(JOB);
    // The cadence is words, never the catalogue key it is looked up with.
    await expect(row).not.toContainText("agents.when");
    // The four widths the design-system gate asks for. PNG: the pull request job uploads only those.
    for (const width of [375, 768, 1440, 3440]) {
      await page.setViewportSize({ width, height: 900 });
      // Crossing the mobile breakpoint remounts the pane: the row found before is detached.
      await expect(async () => {
        await row.scrollIntoViewIfNeeded({ timeout: 2_000 });
        await expect(row).toHaveAttribute("data-verdict", "switchable", { timeout: 2_000 });
      }).toPass({ timeout: 15_000 });
      await page.screenshot({ path: `test-results/visual-proof/ask-enables-${width}.png` });
    }
    await page.setViewportSize({ width: 1440, height: 900 });

    await form.getByText("Switch it on").click();
    await form.getByTestId("ask-submit").click();
    await expect.poll(async () => ((await (await request.get(`${API}/scheduled-jobs/${jobId}`)).json()) as { enabled: boolean }).enabled).toBe(true);
  });
});
