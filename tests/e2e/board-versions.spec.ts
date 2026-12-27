/**
 * board-versions.spec.ts: a version is handled from the screen (card 6d833f05).
 * A technical wait stays inside its version, «no version» counts and filters,
 * and an accepted triage proposal moves the card while its row stays readable.
 *
 * The triage routes are answered by the test (`shared/triage.ts`): the move it
 * makes is the real one, through `/api/plan`.
 *
 * @covers KANBAN-VERSIONS-01
 */
import { test } from "./fixtures/layout.fixture";
import { expect, type Page } from "@playwright/test";
import { mkdirSync, writeFileSync } from "fs";
import { basename } from "path";
import { hermetic } from "./fixtures/hermetic";
import { createTopic, deleteTopic, resetPaneStore, resetProjectPanes, seedProjectPane } from "./helpers/api-fixtures";
import { E2E_BASE } from "./helpers/test-server";
import { canonicalTmpRoot, removeTmpDir } from "./helpers/file-project";
import { projectRow } from "./helpers/project-row";
import { openAddMenuItem } from "./helpers/add-menu";
import { openGlobalBoard } from "./helpers/board-topbar";
import { projectIdForPath } from "../../shared/board";
import type { TriageDecision, TriageModes } from "../../shared/triage";

hermetic(test);

const PROJECT_PATH = `${canonicalTmpRoot()}/e2e-versions-${Date.now()}`;
const PROJECT_ID = projectIdForPath(PROJECT_PATH);
const VERSION = "Release 1.4";
const NEXT = "Release 1.5";
const STUCK = "Ship the signed installer";
const ASKS = "Choose the price page";
const LOOSE = "Tidy the changelog";
let topicId: string | null = null;
const ids: Record<string, string> = {};
let nextMilestone = "";

async function openBoard(page: Page) {
  await page.goto(E2E_BASE);
  const section = page.getByRole("button", { name: /sezione Progetti/ });
  if ((await section.count()) > 0 && (await section.getAttribute("aria-expanded")) === "false") await section.click();
  await projectRow(page, new RegExp(basename(PROJECT_PATH))).click();
  await expect(page.getByTestId("project-window")).toBeVisible({ timeout: 10_000 });
  await (await openAddMenuItem(page)).click();
  await expect(page.getByTestId("kanban-board")).toBeVisible({ timeout: 10_000 });
}

const columns = (page: Page) => page.getByTestId("kanban-columns-row");
const versionCard = (page: Page, title: string) => page.getByTestId("goal-card").filter({ hasText: title });

/** Answers the triage routes with one proposal for the loose card. */
async function stubTriage(page: Page) {
  const modes: TriageModes = { version: "propose", branch: "apply", dependency: "apply", duplicate: "apply", newVersion: "propose", closeVersion: "propose", moveDate: "propose" };
  const decision = {
    id: "d1", projectId: PROJECT_ID, taskId: ids[LOOSE], taskText: LOOSE, kind: "version", value: { version: NEXT },
    reason: "Its title is in the notes of 1.5", state: "proposed", createdAt: new Date().toISOString(), decidedAt: null, decidedBy: null,
  } as TriageDecision;
  let state: TriageDecision["state"] = "proposed";
  await page.route(/\/api\/boards\/[^/]+\/triage(\?.*)?$/, (route) =>
    route.fulfill({ json: { items: route.request().url().includes(PROJECT_ID) ? [{ ...decision, state }] : [], modes } }));
  await page.route(/\/api\/boards\/[^/]+\/triage\/d1\/accept$/, async (route) => {
    const moved = await page.request.put(`${E2E_BASE}/api/plan/links/${ids[LOOSE]}`, { data: { milestoneId: nextMilestone } });
    expect(moved.ok()).toBe(true);
    state = "applied";
    await route.fulfill({ json: { decision: { ...decision, state, decidedBy: "person", decidedAt: new Date().toISOString() } } });
  });
}

test.describe("Versions", () => {
  test.describe.configure({ mode: "serial", timeout: 120_000 });

  test.beforeAll(async ({ request }) => {
    mkdirSync(PROJECT_PATH, { recursive: true });
    writeFileSync(`${PROJECT_PATH}/package.json`, JSON.stringify({ name: "e2e-versions" }));
    topicId = (await createTopic(request, "E2E-Versions", { projectPath: PROJECT_PATH })).id;
    const post = async <T,>(path: string, data: unknown): Promise<T> => {
      const res = await request.post(`${E2E_BASE}${path}`, { data });
      expect(res.ok(), `${path}: ${res.status()}`).toBe(true);
      return (await res.json()) as T;
    };
    for (const [text, status] of [[STUCK, "in_progress"], [ASKS, "in_progress"], [LOOSE, "todo"], ["Write the 1.5 notes", "todo"]]) {
      ids[text!] = (await post<{ id: string }>(`/api/boards/${PROJECT_ID}/tasks`, { text, status })).id;
    }
    // Both delivered with a question: one the board wrote about its own landing, one for a person.
    for (const [text, humanAsk] of [[STUCK, "Land fermo: la coda non parte"], [ASKS, "Quale pagina prezzi pubblico?"]]) {
      await post(`/api/test/tasks/${ids[text!]}/bind-topic`, { topicId });
      const res = await request.patch(`${E2E_BASE}/api/sessions/${encodeURIComponent(`topic:${topicId!.slice(0, 8)}`)}/tasks/${ids[text!]}`, {
        data: { status: "review", summary: "**Cosa e perché**: done.", humanAsk },
      });
      expect(res.status(), await res.text()).toBe(200);
    }
    const { id: areaId } = await post<{ id: string }>("/api/plan/areas", { projectId: PROJECT_ID, name: "App" });
    for (const [title, cards] of [[VERSION, [STUCK, ASKS]], [NEXT, ["Write the 1.5 notes"]]] as const) {
      const { id: milestoneId } = await post<{ id: string }>("/api/plan/milestones", { areaId, title });
      if (title === NEXT) nextMilestone = milestoneId;
      for (const text of cards) {
        expect((await request.put(`${E2E_BASE}/api/plan/links/${ids[text]}`, { data: { milestoneId } })).ok()).toBe(true);
      }
    }
  });

  test.beforeEach(async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await resetPaneStore(page.request, []);
    await resetProjectPanes(page.request, PROJECT_PATH);
    await seedProjectPane(page.request, PROJECT_PATH);
  });

  test.afterAll(async ({ request }) => {
    if (topicId) await deleteTopic(request, topicId);
    removeTmpDir(PROJECT_PATH);
  });

  test("a technical wait stays inside its version, a person's does not", async ({ page }) => {
    await openBoard(page);
    const card = versionCard(page, VERSION);
    await expect(card.getByTestId("goal-technical")).toContainText("1");
    await expect(card.getByTestId("goal-waiting")).toContainText("1");
    await expect(columns(page).getByText(ASKS)).toBeVisible();
    await expect(columns(page).getByText(STUCK)).toHaveCount(0);
    await card.click();
    await expect(page.getByTestId("goal-technical-list").getByText(STUCK)).toBeVisible();
  });

  test("«no version» counts the loose card and filters on it", async ({ page }) => {
    await openBoard(page);
    const chip = page.getByTestId("board-unversioned");
    await expect(chip).toContainText("1");
    await chip.click();
    await expect(columns(page).getByText(LOOSE)).toBeVisible();
    await expect(columns(page).getByText(ASKS)).toHaveCount(0);
    await chip.click();
    await expect(columns(page).getByText(ASKS)).toBeVisible();
  });

  test("a version is dated, closed and reopened from its panel", async ({ page, request }) => {
    await openBoard(page);
    await versionCard(page, NEXT).click();
    const panel = page.getByTestId("goal-panel");
    const stored = async () => {
      const tree = await (await request.get(`${E2E_BASE}/api/plan?projectId=${PROJECT_ID}&view=goals`)).json() as {
        projects: { areas: { milestones: { id: string; status: string; targetDate?: string | null }[] }[] }[];
      };
      return tree.projects[0]!.areas[0]!.milestones.find((m) => m.id === nextMilestone)!;
    };
    await panel.getByTestId("goal-date").getByRole("button").click();
    await page.getByRole("dialog").getByRole("button", { name: /\b28 /i }).first().click();
    await expect.poll(async () => (await stored()).targetDate ?? "").toMatch(/-28$/);
    await expect(versionCard(page, NEXT).getByTestId("goal-target")).toBeVisible();

    await panel.getByTestId("goal-close-version").click();
    await page.getByRole("dialog").getByRole("button", { name: /Chiudi versione|Close version/ }).click();
    await expect(panel.getByTestId("goal-closed")).toBeVisible();
    await expect.poll(async () => (await stored()).status).toBe("done");
    await panel.getByTestId("goal-reopen").click();
    await expect.poll(async () => (await stored()).status).toBe("open");
  });

  test("on the board of every project a card says its version", async ({ page }) => {
    await page.goto(E2E_BASE);
    await openGlobalBoard(page);
    // The loose card has no version and says nothing: only the other one does.
    await expect(columns(page).getByText(LOOSE)).toBeVisible();
    await expect(columns(page).getByTestId("card-version")).toHaveText([VERSION]);
  });

  test("each choice of the triage is applied, proposed or off, from the board settings", async ({ page }) => {
    await stubTriage(page);
    let sent: Partial<TriageModes> | null = null;
    await page.route(/\/api\/boards\/[^/]+\/workflow$/, async (route) => {
      if (route.request().method() !== "PUT") return route.fallback();
      sent = (route.request().postDataJSON() as { triage: TriageModes }).triage;
      await route.fulfill({ json: {} });
    });
    await openBoard(page);
    await page.getByTestId("kanban-board").getByTitle("Impostazioni auto-dispatch").click();
    await page.getByTestId("board-settings-menu").getByText("Questa board", { exact: true }).last().click();
    const off = page.getByTestId("triage-mode-duplicate-off");
    await off.click();
    await expect(off).toHaveAttribute("aria-checked", "true");
    expect(sent).toMatchObject({ duplicate: "off", version: "propose", branch: "apply" });
  });

  test("an accepted proposal moves the card and its row stays readable", async ({ page }) => {
    await stubTriage(page);
    await openBoard(page);
    await page.getByTestId("board-proposals").click();
    const row = page.getByTestId("triage-row");
    await expect(row.getByTestId("triage-reason")).toHaveText("Its title is in the notes of 1.5");
    await row.getByTestId("triage-accept").click();
    await expect(row).toHaveAttribute("data-state", "applied");
    await expect(row).toContainText(LOOSE);
    await expect(row).toContainText(NEXT);
    await expect(row.getByTestId("triage-undo")).toBeVisible();
    await expect(columns(page).getByText(LOOSE)).toHaveCount(0);
    await expect(page.getByTestId("board-unversioned")).toContainText("0");
  });
});
