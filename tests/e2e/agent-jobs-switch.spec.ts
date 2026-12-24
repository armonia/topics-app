/**
 * agent-jobs-switch.spec.ts: the «automations created by agents start on
 * their own» switch in the tools settings page, and what it changes for a job
 * created by an agent.
 *
 * Proved, with a before and an after shot at the four widths of the visual proof:
 *   1. off by default: a job an agent creates is paused;
 *   2. turned on, it writes only its own key and stays on after a reload, and
 *      the next job of an agent is born on;
 *   3. turned off, the rest of the JSON is still there.
 *
 * @covers PERSON-SIG-16
 */
import { test as base, expect, type APIRequestContext, type Page } from "@playwright/test";
import { hermetic } from "./fixtures/hermetic";
import { goToApp } from "./helpers";
import { openHomePanel } from "./helpers/user-menu";
import { E2E_BASE } from "./helpers/test-server";

const test = base;
hermetic(test);

const WIDTHS = [{ name: "375", width: 375, height: 812 }, { name: "768", width: 768, height: 1024 }, { name: "1440", width: 1440, height: 900 }, { name: "3440", width: 3440, height: 1440 }];
const REST = { owner: { channel: "", chat: "e2e-room", thread: "" }, quietHours: { from: "22:00", to: "08:00", tz: "UTC" } };

// The owner of the delivery is the person's to set: the request carries the interface mark.
const setDelivery = async (request: APIRequestContext, scheduledDelivery: string | null) => {
  const res = await request.put(`${E2E_BASE}/api/app-settings`, { headers: { "X-Topics-Action-Origin": "interface" }, data: { scheduledDelivery } });
  expect(res.status()).toBe(200);
};
async function delivery(request: APIRequestContext): Promise<unknown> {
  return JSON.parse((await (await request.get(`${E2E_BASE}/api/app-settings`)).json()).settings.scheduledDelivery);
}

/**
 * A job as an agent's tool creates it, deleted at once: only how it was born counts here. An agent job, not a
 * command: a command goes through the permission reviewer, whose model does not answer on this bench.
 */
async function bornOn(request: APIRequestContext): Promise<boolean> {
  const job = await (await request.post(`${E2E_BASE}/api/scheduled-jobs`, {
    data: { name: "Report e2e", createdBy: "agent:e2e", schedule: { kind: "cron", expr: "0 9 1 1 *", tz: "UTC" }, action: { kind: "agent", prompt: "report" } },
  })).json() as { id: string; enabled: boolean };
  await request.delete(`${E2E_BASE}/api/scheduled-jobs/${job.id}`);
  return job.enabled;
}

async function openSwitch(page: Page) {
  await goToApp(page);
  const panel = await openHomePanel(page, "tools");
  const row = panel.getByTestId("settings-agent-jobs");
  const toggle = row.getByRole("switch");
  await expect(toggle).toBeEnabled({ timeout: 15_000 });
  await row.scrollIntoViewIfNeeded();
  return toggle;
}

for (const w of WIDTHS) {
  test.describe(`automazioni degli agenti a ${w.name} px`, () => {
    test.use({ viewport: { width: w.width, height: w.height } });
    test.beforeEach(async ({ request }) => { await setDelivery(request, JSON.stringify(REST)); });
    test.afterEach(async ({ request }) => { await setDelivery(request, null).catch(() => {}); });

    test("PERSON-SIG-16: spento di default, acceso fa partire i lavori degli agenti e conserva il resto", async ({ page, request }, testInfo) => {
      let toggle = await openSwitch(page);
      await expect(toggle).toHaveAttribute("aria-checked", "false");
      expect(await bornOn(request)).toBe(false);
      await page.screenshot({ path: testInfo.outputPath(`spento-${w.name}.png`) });

      await toggle.click();
      await expect(toggle).toHaveAttribute("aria-checked", "true");
      expect(await delivery(request)).toEqual({ ...REST, agentJobs: "auto" });
      expect(await bornOn(request)).toBe(true);
      await page.screenshot({ path: testInfo.outputPath(`acceso-${w.name}.png`) });

      toggle = await openSwitch(page);
      await expect(toggle).toHaveAttribute("aria-checked", "true");
      await toggle.click();
      await expect(toggle).toHaveAttribute("aria-checked", "false");
      expect(await delivery(request)).toEqual({ ...REST, agentJobs: "ask" });
    });
  });
}
