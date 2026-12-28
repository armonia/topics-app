/**
 * THE PROJECT QUOTA METER (project quota, USAGE-31).
 *
 * What a project used of its limit in the last 24 hours is in the project's
 * menu, in words, and never on its row (decided on 27/12: the row keeps its
 * room for the name). The Dashboard's usage section carries the same numbers in
 * a table with the 7-day points, the limit, where the points went by surface
 * and the heaviest chats: calm under 80% of the limit, amber from 80%, red
 * above it.
 *
 * The quota reading is seeded at the network (`/api/usage/projects/quota`
 * answers a fixture keyed by the scene's projects): the count itself is
 * covered by `server/usage/project-quota.test.ts`. This spec is about what a
 * person sees: the numbers, the three tones, and that the Dashboard table and
 * the project's menu agree.
 *
 * Mutation: with `quotaTone` (lib/projectQuotaMeter.ts) turning amber at 90%
 * instead of 80%, «8/10 is amber» is red; with it comparing `>=` to the limit
 * instead of `>`, «10/10 is amber, not red» is red.
 *
 * Video on: the recording is the proof.
 *
 * @covers USAGE-31
 */
import { expect, test, type Page } from "@playwright/test";
import { hermetic } from "./fixtures/hermetic";
import { resetPaneStore } from "./helpers/api-fixtures";
import { openSceneInSidebar, seedScene, type Scene } from "./helpers/shot-scene";
import { goToApp } from "./helpers";
import { canonicalTmpRoot } from "./helpers/test-server";
import { projectIdForPath } from "../../shared/board";
import { QUOTA_SURFACES, type ProjectQuotaResponse, type ProjectQuotaRow, type QuotaSurface } from "../../shared/usage-shapes";
import { VIDEO_ON } from "./video-evidence";
import { projectRow } from "./helpers/project-row";
import { openProjectUsage } from "./helpers/project-usage-level";

hermetic(test);
test.use({ video: VIDEO_ON });
test.describe.configure({ mode: "serial", timeout: 150_000 });

function surfaces(day: Partial<Record<QuotaSurface, number>>): ProjectQuotaRow["surfaces"] {
  return Object.fromEntries(QUOTA_SURFACES.map((s) => [s, { points24h: day[s] ?? 0, points7d: (day[s] ?? 0) * 3 }])) as ProjectQuotaRow["surfaces"];
}

function row(path: string, points24h: number, day: Partial<Record<QuotaSurface, number>>, limit: number | null = 10): ProjectQuotaRow {
  return {
    projectId: projectIdForPath(path), projectPath: path, points24h, points7d: points24h * 3, weighted24h: 1, weighted7d: 3, limit,
    limitUnit: "points", limitValue: limit, measured24h: points24h, brakePoints24h: points24h, brakeCents24h: 0,
    surfaces: surfaces(day),
    topChats: [{ topicId: "chat-1", title: "Checkout review", surface: "chat", points24h: points24h / 2, points7d: points24h * 1.5 }],
  };
}

test.describe("project quota meter", () => {
  let scene: Scene | null = null;
  // What the seeded endpoint answers; a test changes it and reloads.
  let points = { acme: 7, studio: 8 };
  // A project nobody configured has no limit; the meter still shows its spend.
  let limit: number | null = 10;

  async function seedQuota(page: Page): Promise<void> {
    await page.route("**/api/usage/projects/quota", async (route) => {
      const body: ProjectQuotaResponse = {
        cachedAt: new Date().toISOString(), quotaHistory: true,
        projects: [
          row(scene!.dirOf("acme-web"), points.acme, { chat: points.acme - 2, cardSubagent: 2 }, limit),
          row(scene!.dirOf("studio-x"), points.studio, { card: points.studio }, limit),
        ],
      };
      await route.fulfill({ json: body });
    });
  }

  test.beforeAll(async ({ request }) => {
    scene = await seedScene(request, `${canonicalTmpRoot()}/e2e-project-quota-meter-${Date.now().toString(36)}`);
  });
  test.afterAll(async ({ request }) => { await scene?.cleanup(request); });
  test.beforeEach(async ({ request }) => {
    if (!scene) return;
    await resetPaneStore(request, []);
    await openSceneInSidebar(request, scene);
  });

  test("the table turns amber at 80% of the limit and red above it, and no row of the column says a share", async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    const table = async () => {
      await expect.poll(() => page.evaluate(() => {
        window.dispatchEvent(new CustomEvent("topics:open-utility", { detail: { type: "dashboard" } }));
        return document.querySelector('[data-testid="dashboard-pane"]') !== null;
      }), { timeout: 20_000 }).toBe(true);
      const rows = page.getByTestId("project-quota-table").getByTestId("project-quota-row");
      await expect(rows).toHaveCount(2, { timeout: 30_000 });
      return { acme: rows.filter({ hasText: "acme-web" }), studio: rows.filter({ hasText: "studio-x" }) };
    };
    points = { acme: 7, studio: 8 };
    await seedQuota(page);
    await goToApp(page);
    const under = await table();
    await expect(under.acme).toHaveAttribute("data-tone", "ok");
    await expect(under.studio).toHaveAttribute("data-tone", "warn");
    await expect(projectRow(page, "acme-web")).not.toContainText("%");
    // Exactly at the limit is still amber; one past it is red.
    points = { acme: 10, studio: 11 };
    await page.reload();
    const at = await table();
    await expect(at.acme).toHaveAttribute("data-tone", "warn");
    await expect(at.studio).toHaveAttribute("data-tone", "over");
  });

  test("a project with spend and no limit says the points alone, with no share of anything", async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    points = { acme: 35, studio: 21 };
    limit = null;
    await seedQuota(page);
    await goToApp(page);
    const side = projectRow(page, "acme-web");
    await expect(side).toBeVisible({ timeout: 30_000 });
    await side.click({ button: "right" });
    await openProjectUsage(page);
    await expect(page.getByTestId("project-row-facts")).toContainText("35% di una settimana di account Claude");
    await expect(page.getByTestId("project-row-facts")).toContainText("nessun limite impostato");
    limit = 10;
  });

  test("the Dashboard table carries the same points, the limit, the surfaces and the heaviest chats", async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    points = { acme: 7, studio: 12 };
    await seedQuota(page);
    await goToApp(page);
    await expect.poll(() => page.evaluate(() => {
      window.dispatchEvent(new CustomEvent("topics:open-utility", { detail: { type: "dashboard" } }));
      return document.querySelector('[data-testid="dashboard-pane"]') !== null;
    }), { timeout: 20_000 }).toBe(true);

    const table = page.getByTestId("project-quota-table");
    await expect(table).toBeVisible({ timeout: 30_000 });
    const rows = table.getByTestId("project-quota-row");
    await expect(rows).toHaveCount(2);
    const acme = rows.filter({ hasText: "acme-web" });
    const studio = rows.filter({ hasText: "studio-x" });
    await expect(acme.getByTestId("project-quota-day")).toHaveText("7");
    await expect(acme).toHaveAttribute("data-tone", "ok");
    await expect(studio.getByTestId("project-quota-day")).toHaveText("12");
    await expect(studio).toHaveAttribute("data-tone", "over");
    await expect(acme).toContainText("21");
    await expect(acme).toContainText("70%");

    await acme.getByRole("button").click();
    const detail = acme.getByTestId("project-quota-detail");
    await expect(detail).toContainText("Checkout review");
    await expect(detail).toContainText("5");

    // The menu of the same project says the same number, its row none.
    const side = projectRow(page, "studio-x");
    await expect(side).not.toContainText("%");
    await side.click({ button: "right" });
    await openProjectUsage(page);
    await expect(page.getByTestId("project-row-facts")).toContainText("120% del limite");
  });
});
