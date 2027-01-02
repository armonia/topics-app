/**
 * board-goal-dossier.spec.ts: an open version is as complete as the card of a
 * task: when it is finished, who is on it now, the evidence of the deliveries,
 * what happened and the done cards, in the two widths of the task drawer.
 *
 * @covers KANBAN-GOAL-CARD-03
 */
import { test } from "./fixtures/layout.fixture";
import { expect, type APIRequestContext, type Page } from "@playwright/test";
import { mkdirSync, writeFileSync } from "fs";
import { basename } from "path";
import { hermetic } from "./fixtures/hermetic";
import { createTopic, deleteTopic, holdDispatchReconcile, resetPaneStore, resetProjectPanes, seedProjectPane } from "./helpers/api-fixtures";
import { E2E_BASE, testServerEnv } from "./helpers/test-server";
import { canonicalTmpDir, removeTmpDir } from "./helpers/file-project";
import { projectRow } from "./helpers/project-row";
import { openAddMenuItem } from "./helpers/add-menu";
import { videoIfAllowed } from "./helpers/recording";
import { projectIdForPath } from "../../shared/board";

hermetic(test);
test.use({ video: videoIfAllowed("on"), viewport: { width: 1440, height: 900 } });

// A demo must read like a real board: what is unique stays in the parent folder.
const ROOT = canonicalTmpDir("e2e-goal-dossier");
const PROJECT_PATH = `${ROOT}/Amministrazione`;
const PROJECT_ID = projectIdForPath(PROJECT_PATH);
const MEDIA = `${testServerEnv().TOPICS_HOME}/media`;
const VERSION = "Fatturazione 2.0";
const CRITERIA = "Una fattura di prova si scarica in PDF con il totale giusto, in meno di 2 secondi";
const DELIVERED = "Scarica la fattura in PDF";
const WORKING = "Numerazione che riparte ogni anno";
const QUEUED = "Avviso prima della scadenza";
const topics: string[] = [];
const staged: { id: string; topicId: string; dispatchState: string }[] = [];

const picture = (name: string, accent: string, rows: number) => {
  const path = `${MEDIA}/goal-dossier-${name}.svg`;
  const lines = Array.from({ length: rows }, (_, i) => `<rect x="60" y="${190 + i * 56}" width="${520 - (i % 3) * 70}" height="18" rx="4" fill="#cbd5e1"/><rect x="800" y="${190 + i * 56}" width="100" height="18" rx="4" fill="#94a3b8"/>`).join("");
  writeFileSync(path, `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 960 600"><rect width="960" height="600" fill="#f8fafc"/><rect width="960" height="72" fill="${accent}"/><rect x="60" y="110" width="300" height="34" rx="6" fill="#334155"/>${lines}</svg>`);
  return path;
};

async function post<T>(request: APIRequestContext, path: string, data: unknown): Promise<T> {
  const res = await request.post(`${E2E_BASE}${path}`, { data });
  expect(res.ok(), `${path}: ${res.status()} ${res.ok() ? "" : await res.text()}`).toBe(true);
  return (await res.json()) as T;
}

async function openVersion(page: Page) {
  const section = page.getByRole("button", { name: /sezione Progetti/ });
  if ((await section.count()) > 0 && (await section.getAttribute("aria-expanded")) === "false") await section.click();
  await projectRow(page, new RegExp(basename(PROJECT_PATH))).click();
  await expect(page.getByTestId("project-window")).toBeVisible({ timeout: 10_000 });
  await (await openAddMenuItem(page)).click();
  await expect(page.getByTestId("kanban-board")).toBeVisible({ timeout: 10_000 });
  await page.getByTestId("goal-card").click();
  await expect(page.getByTestId("goal-panel")).toBeVisible();
}

test.describe("A version as complete as a task", () => {
  test.describe.configure({ timeout: 90_000 });

  test.beforeAll(async ({ request }) => {
    mkdirSync(PROJECT_PATH, { recursive: true });
    mkdirSync(MEDIA, { recursive: true });
    writeFileSync(`${PROJECT_PATH}/package.json`, JSON.stringify({ name: "amministrazione" }));
    topics.push((await createTopic(request, "Fatture", { projectPath: PROJECT_PATH })).id);
    const cards = [
      { area: "Fatture", text: DELIVERED, status: "done", preview: picture("pdf", "#2563eb", 6) },
      { area: "Fatture", text: "Righe lunghe che vanno a capo", status: "done", preview: picture("rows", "#0f766e", 4) },
      { area: "Fatture", text: WORKING, status: "in_progress", dispatch: "working" },
      { area: "Fatture", text: "Nota di credito da una fattura", status: "review", preview: picture("credit", "#7c3aed", 5) },
      { area: "Pagamenti", text: "Incassi del mese in una pagina", status: "done", preview: picture("month", "#b45309", 7) },
      { area: "Pagamenti", text: QUEUED, status: "todo", dispatch: "queued" },
      { area: "Pagamenti", text: "Esporta gli incassi per il commercialista", status: "todo" },
    ];
    const criteria: Record<string, string> = { Fatture: CRITERIA, Pagamenti: "Gli incassi di dicembre tornano con l'estratto conto, al centesimo" };
    const milestones: Record<string, string> = {};
    for (const [area, completionCriteria] of Object.entries(criteria)) {
      const { id: areaId } = await post<{ id: string }>(request, "/api/plan/areas", { projectId: PROJECT_ID, name: area });
      milestones[area] = (await post<{ id: string }>(request, "/api/plan/milestones", { areaId, title: VERSION, completionCriteria, owner: "Lucia" })).id;
    }
    // All of them first: a card at work must not be there while the others are born.
    const ids: string[] = [];
    for (const card of cards) {
      ids.push((await post<{ id: string }>(request, `/api/boards/${PROJECT_ID}/tasks`, { text: card.text, status: "todo", source: "riunione del lunedì" })).id);
    }
    for (const [i, card] of cards.entries()) {
      const id = ids[i]!;
      const moved = await request.patch(`${E2E_BASE}/api/boards/${PROJECT_ID}/tasks/${id}`, { data: { status: card.status, ...(card.preview ? { previewImage: card.preview } : {}) } });
      expect(moved.ok(), card.text).toBe(true);
      expect((await request.put(`${E2E_BASE}/api/plan/links/${id}`, { data: { milestoneId: milestones[card.area] } })).ok()).toBe(true);
      if (!card.dispatch) continue;
      const topic = await createTopic(request, card.text, { projectPath: PROJECT_PATH });
      topics.push(topic.id);
      staged.push({ id, topicId: topic.id, dispatchState: card.dispatch });
    }
  });

  test.beforeEach(async ({ page }) => {
    await resetPaneStore(page.request, []);
    await resetProjectPanes(page.request, PROJECT_PATH);
    await seedProjectPane(page.request, PROJECT_PATH);
    // No agent is behind these chips: without the hold the dispatcher takes them back in 10-20 s.
    await holdDispatchReconcile(page.request, 90_000);
    for (const { id, ...agent } of staged) {
      // A chip taken back before the hold moved its card too.
      if (agent.dispatchState === "working") expect((await page.request.patch(`${E2E_BASE}/api/boards/${PROJECT_ID}/tasks/${id}`, { data: { status: "in_progress" } })).ok()).toBe(true);
      await post(page.request, `/api/test/tasks/${id}/bind-topic`, agent);
    }
    await page.goto(E2E_BASE);
  });

  test.afterAll(async ({ request }) => {
    for (const id of topics) await deleteTopic(request, id);
    removeTmpDir(ROOT);
  });

  test("says what it has to reach, who is on it, and shows the deliveries", async ({ page }) => {
    await openVersion(page);
    const panel = page.getByTestId("goal-panel");
    await expect(panel.getByTestId("goal-brief")).toContainText(CRITERIA);
    await expect(panel.getByTestId("goal-owner")).toContainText("Lucia");

    const working = panel.getByTestId("goal-working");
    await expect(working).toContainText(WORKING);
    await expect(working).not.toContainText(QUEUED);

    await expect(panel.getByTestId("goal-evidence").locator("img")).toHaveCount(4);
    // In the flow their percentage height froze WebKit on a version with many cards.
    for (const img of await panel.getByTestId("goal-evidence").locator("img").all()) await expect(img).toHaveCSS("position", "absolute");
    await panel.getByTestId("goal-done-toggle").click();
    await expect(panel.getByTestId("goal-done").getByRole("listitem")).toHaveCount(3);
    await expect(panel.getByTestId("goal-history")).toContainText(DELIVERED);

    await panel.getByTestId("goal-evidence").getByRole("button", { name: DELIVERED }).click();
    await expect(page.getByTestId("task-detail-drawer")).toContainText(DELIVERED);
    await page.keyboard.press("Escape");
    await expect(panel.getByTestId("goal-evidence")).toBeVisible();
  });

  test("«finished when» is written in place and stays after a reload", async ({ page }) => {
    await openVersion(page);
    const brief = page.getByTestId("goal-brief");
    const changed = "Gli incassi tornano con l'estratto conto di tutto l'anno";
    await brief.getByRole("button", { name: /Gli incassi/ }).click();
    const field = brief.locator("textarea");
    await field.fill(changed);
    await field.blur();
    await expect(brief.getByRole("button", { name: changed })).toBeVisible();
    await page.reload();
    await expect(page.getByTestId("goal-card")).toBeVisible();
    if (!(await page.getByTestId("goal-panel").isVisible())) await page.getByTestId("goal-card").click();
    await expect(page.getByTestId("goal-brief")).toContainText(changed);
  });

  test("texts that cannot be read say so, and a retry brings them", async ({ page }) => {
    let broken = true;
    await page.route(/\/api\/plan\?projectId=[^&]+$/, (route) => (broken ? route.fulfill({ status: 500, json: { error: "down" } }) : route.continue()));
    await openVersion(page);
    const brief = page.getByTestId("goal-brief");
    await expect(brief.getByRole("alert")).toBeVisible();
    broken = false;
    await brief.getByRole("button").click();
    await expect(brief).toContainText(CRITERIA);
  });

  test("the wide version has two columns and remembers its width", async ({ page }) => {
    await openVersion(page);
    const panel = page.getByTestId("goal-panel");
    const narrow = (await panel.boundingBox())!.width;
    await panel.getByTestId("goal-wide-toggle").click();
    await expect(panel.getByTestId("goal-two-columns")).toBeVisible();
    expect((await panel.boundingBox())!.width).toBeGreaterThan(narrow * 1.5);
    // What is said sits under what is going on, in the right column, and what was typed survives the switch.
    const words = "La fattura di prova va mandata a Lucia";
    await panel.getByTestId("task-reply-input").fill(words);
    const columns = (await panel.getByTestId("goal-two-columns").boundingBox())!;
    expect((await panel.getByTestId("goal-conversation").boundingBox())!.x).toBeGreaterThanOrEqual(columns.x + columns.width / 2 - 1);
    await panel.getByTestId("goal-wide-toggle").click();
    await expect(panel.getByTestId("goal-working")).toBeVisible();
    await expect(panel.getByTestId("task-reply-input")).toHaveValue(words);
    await panel.getByTestId("goal-wide-toggle").click();
    await panel.getByTestId("goal-close").click();
    await page.getByTestId("goal-card").click();
    await expect(panel.getByTestId("goal-two-columns")).toBeVisible();
  });

  for (const theme of ["light", "dark"] as const) {
    test(`fits every width, ${theme}`, async ({ page }, info) => {
      await page.emulateMedia({ colorScheme: theme });
      await openVersion(page);
      const panel = page.getByTestId("goal-panel");
      for (const [width, height] of [[375, 800], [768, 1000], [1440, 1000], [3440, 1300]] as const) {
        await page.setViewportSize({ width, height });
        // Crossing into the phone layout can remount the board, which closes what was open in it.
        await expect(async () => {
          if (!(await panel.isVisible())) await page.getByTestId("goal-card").click({ timeout: 1_000 });
          await expect(panel).toBeVisible({ timeout: 1_000 });
        }).toPass({ timeout: 10_000 });
        // Full screen on a phone and a tablet: nothing to widen.
        if (width < 1024) await expect(panel.getByTestId("goal-wide-toggle")).toBeHidden();
        const past = await panel.evaluate((el) => Math.max(0, ...[...el.querySelectorAll("*")].map((n) => n.getBoundingClientRect().right - el.getBoundingClientRect().right)));
        expect(past, `nothing runs past the panel at ${width}`).toBeLessThanOrEqual(1);
        await page.screenshot({ path: info.outputPath(`version-${width}-${theme}.png`) });
      }
      const wide = panel.getByTestId("goal-wide-toggle");
      if ((await wide.count()) === 0) return;
      await page.setViewportSize({ width: 1440, height: 1000 });
      await wide.click();
      await expect(panel.getByTestId("goal-two-columns")).toBeVisible();
      await page.screenshot({ path: info.outputPath(`version-wide-1440-${theme}.png`) });
    });
  }
});
