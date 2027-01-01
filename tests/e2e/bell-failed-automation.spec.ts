/**
 * AN AUTOMATION THAT FAILED IS IN SIGHT (AUTO-05). A backup that stops is found
 * by nobody under a closed «Other»: in the bell it has a row of its own, open,
 * with the sign of an error, on the number. One row however many rounds failed:
 * it says how many in a row and since when, a click opens the automation, and a
 * good round takes it away by itself.
 *
 * @covers AUTO-05
 * @covers HUBBR-06
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { expect, test, type Page } from "@playwright/test";
import { hermetic } from "./fixtures/hermetic";
import { resetPaneStore } from "./helpers/api-fixtures";
import { canonicalTmpDir, removeTmpDir } from "./helpers/file-project";
import { inboxBell } from "./helpers/phone-home-tools";
import { E2E_BASE } from "./helpers/test-server";

hermetic(test);
test.describe.configure({ timeout: 120_000 });

const PERSON = { "X-Topics-Action-Origin": "interface" };
const NAME = "Copia di sicurezza del database";
const jobsUrl = `${E2E_BASE}/api/scheduled-jobs`;
let root = "";
let job = "";

const panel = (page: Page) => page.getByTestId("inbox-panel");

/** Runs it once and waits for the round to end as `status`. */
async function round(page: Page, n: number, status: "ok" | "error") {
  const started = await page.request.post(`${jobsUrl}/${job}/run`, { headers: PERSON, data: {} });
  expect(started.ok(), await started.text()).toBe(true);
  await expect.poll(async () => {
    const { runs } = (await (await page.request.get(`${jobsUrl}/${job}/runs?limit=20`)).json()) as { runs: { status: string }[] };
    return [runs.length, runs[0]?.status];
  }, { timeout: 30_000 }).toEqual([n, status]);
}

test.beforeEach(async ({ page }) => {
  root = canonicalTmpDir("e2e-bell-failed");
  mkdirSync(root, { recursive: true });
  await resetPaneStore(page.request, []);
  const made = await page.request.post(jobsUrl, { headers: PERSON, data: {
    name: NAME, projectId: null, schedule: { kind: "cron", expr: "0 3 * * *", tz: "UTC" }, deliver: null,
    // It fails until the file is there.
    action: { kind: "command", argv: ["test", "-f", `${root}/disk`], cwd: root },
  } });
  expect(made.ok(), await made.text()).toBe(true);
  job = ((await made.json()) as { id: string }).id;
});
test.afterEach(async ({ page }) => {
  await page.request.delete(`${jobsUrl}/${job}`, { headers: PERSON });
  removeTmpDir(root);
});

for (const [width, height] of [[375, 812], [768, 1024], [1440, 900], [3440, 1440]] as const) {
  test(`one row, out of «Other» and on the number, until a round ends well, at ${width}`, async ({ browser }, testInfo) => {
    const context = await browser.newContext({ baseURL: E2E_BASE, viewport: { width, height }, hasTouch: width < 500, isMobile: width < 500, locale: "it-IT" });
    const page = await context.newPage();
    try {
      await round(page, 1, "error");
      await page.goto("/");
      await (await inboxBell(page)).click();
      const failed = panel(page).getByTestId("bell-failed");
      const row = failed.getByTestId("inbox-row");
      await expect(row).toHaveCount(1, { timeout: 30_000 });
      await expect(row).toContainText(NAME);
      await expect(row).toContainText("Ultimo giro fallito");
      await expect(panel(page).getByTestId("inbox-now-count")).toHaveText("1");
      await expect(panel(page).getByTestId("inbox-now-count")).toHaveAttribute("title", "Un’automazione non riuscita");

      // It goes on failing: still one row, and now it says how many times and since when.
      await round(page, 2, "error");
      await round(page, 3, "error");
      await expect(row).toContainText(/Fallita 3 volte, la prima: \d{2}:\d{2}/, { timeout: 30_000 });
      await expect(row).toHaveCount(1);
      await expect(panel(page).getByTestId("inbox-now-count")).toHaveText("1");
      // Painted and read back: the colour itself may be written in any space.
      const ink = await row.locator("svg").first().evaluate((el) => {
        const paper = document.createElement("canvas").getContext("2d")!;
        paper.fillStyle = getComputedStyle(el).color;
        paper.fillRect(0, 0, 1, 1);
        return [...paper.getImageData(0, 0, 1, 1).data.slice(0, 3)];
      });
      expect(ink[0]!, "the sign of an error is red").toBeGreaterThan(Math.max(ink[1]!, ink[2]!) + 60);
      for (const scheme of ["light", "dark"] as const) {
        await page.emulateMedia({ colorScheme: scheme });
        await expect(page.locator("html")).toHaveClass(scheme === "dark" ? /\bdark\b/ : /^(?!.*\bdark\b)/);
        await page.screenshot({ type: "jpeg", quality: 80, path: testInfo.outputPath(`bell-failed-${width}-${scheme}.jpg`) });
      }

      // A good round takes it away by itself.
      writeFileSync(`${root}/disk`, "");
      await round(page, 4, "ok");
      await expect(row).toHaveCount(0, { timeout: 30_000 });
      await expect(failed).toHaveCount(0);
    } finally { await context.close(); }
  });
}

test("a click opens the automation, where its rounds are", async ({ page }) => {
  await round(page, 1, "error");
  await page.goto("/");
  await (await inboxBell(page)).click();
  await panel(page).getByTestId("bell-failed").getByTestId("inbox-row").locator("button").first().click();
  await expect(panel(page)).toHaveCount(0);
  await expect(page.getByTestId("automations-pane").getByTestId("automation-row").filter({ hasText: NAME })).toHaveAttribute("data-open", "true", { timeout: 20_000 });
});
