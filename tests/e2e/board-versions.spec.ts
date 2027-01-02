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
import { boardCommand, closeBoardSheet, openBoardSettings, openBoardSheet, showOnBoard } from "./helpers/board-sheet";
import { projectIdForPath } from "../../shared/board";
import type { TriageDecision, TriageModes } from "../../shared/triage";

hermetic(test);

const PROJECT_PATH = `${canonicalTmpRoot()}/e2e-versions-${Date.now()}`;
const PROJECT_ID = projectIdForPath(PROJECT_PATH);
/** A second project that uses no version. */
const BARE_PATH = `${canonicalTmpRoot()}/e2e-versionless-${Date.now()}`;
const BARE_CARD = "A card of a project without versions";
let bareTopicId: string | null = null;
const VERSION = "Release 1.4";
const NEXT = "Release 1.5";
const STUCK = "Ship the signed installer";
const ASKS = "Choose the price page";
const LOOSE = "Tidy the changelog";
const NOTES = "Write the 1.5 notes";
let topicId: string | null = null;
const ids: Record<string, string> = {};
let nextMilestone = "";

async function openBoard(page: Page, projectPath = PROJECT_PATH) {
  await seedProjectPane(page.request, projectPath);
  await page.goto(E2E_BASE);
  const section = page.getByRole("button", { name: /sezione Progetti/ });
  if ((await section.count()) > 0 && (await section.getAttribute("aria-expanded")) === "false") await section.click();
  await projectRow(page, new RegExp(basename(projectPath))).click();
  await expect(page.getByTestId("project-window")).toBeVisible({ timeout: 10_000 });
  await (await openAddMenuItem(page)).click();
  await expect(page.getByTestId("kanban-board")).toBeVisible({ timeout: 10_000 });
}

const columns = (page: Page) => page.getByTestId("kanban-columns-row");
const versionCard = (page: Page, title: string) => page.getByTestId("goal-card").filter({ hasText: title });

/**
 * Reads the board while the checks of the stuck card run. A seeded «running» has no run behind it: the server takes it
 * back every thirty seconds, and the card then waits for the person. It is said again until `read` has seen it whole;
 * the PATCH after it is what tells the windows.
 */
async function whileChecksRun(page: Page, read: () => Promise<void>) {
  await expect(async () => {
    const seeded = await page.request.post(`${E2E_BASE}/api/test/tasks/${ids[STUCK]}/checks`, { data: { state: "running" } });
    expect(seeded.ok(), await seeded.text()).toBe(true);
    const told = await page.request.patch(`${E2E_BASE}/api/boards/${PROJECT_ID}/tasks/${ids[STUCK]}`, { data: { priority: 3 } });
    expect(told.ok(), await told.text()).toBe(true);
    await read();
  }).toPass({ timeout: 30_000 });
}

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
    for (const [text, status] of [[STUCK, "in_progress"], [ASKS, "in_progress"], [LOOSE, "todo"], [NOTES, "todo"]]) {
      ids[text!] = (await post<{ id: string }>(`/api/boards/${PROJECT_ID}/tasks`, { text, status })).id;
    }
    // Both delivered: one with nothing to ask, one with a question for a person.
    const question = {
      humanAsk: "Quale pagina prezzi pubblico?", humanAskShort: "Quale pagina prezzi pubblico?",
      humanAskYes: "La pagina scelta va sul sito.", humanAskOptions: ["Quella con tre piani", "Quella con due piani"],
    };
    for (const [text, asks] of [[STUCK, {}], [ASKS, question]] as const) {
      await post(`/api/test/tasks/${ids[text]}/bind-topic`, { topicId });
      const res = await request.patch(`${E2E_BASE}/api/sessions/${encodeURIComponent(`topic:${topicId!.slice(0, 8)}`)}/tasks/${ids[text]}`, {
        data: { status: "review", summary: "**Cosa e perché**: done.", ...asks },
      });
      expect(res.status(), await res.text()).toBe(200);
    }
    const { id: areaId } = await post<{ id: string }>("/api/plan/areas", { projectId: PROJECT_ID, name: "App" });
    for (const [title, cards] of [[VERSION, [STUCK, ASKS]], [NEXT, [NOTES]]] as const) {
      const { id: milestoneId } = await post<{ id: string }>("/api/plan/milestones", { areaId, title });
      if (title === NEXT) nextMilestone = milestoneId;
      for (const text of cards) {
        expect((await request.put(`${E2E_BASE}/api/plan/links/${ids[text]}`, { data: { milestoneId } })).ok()).toBe(true);
      }
    }
  });

  test.beforeAll(async ({ request }) => {
    mkdirSync(BARE_PATH, { recursive: true });
    writeFileSync(`${BARE_PATH}/package.json`, JSON.stringify({ name: "e2e-versionless" }));
    bareTopicId = (await createTopic(request, "E2E-Versionless", { projectPath: BARE_PATH })).id;
    const res = await request.post(`${E2E_BASE}/api/boards/${projectIdForPath(BARE_PATH)}/tasks`, { data: { text: BARE_CARD, status: "todo" } });
    expect(res.ok()).toBe(true);
  });

  test.beforeEach(async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await resetPaneStore(page.request, []);
    for (const path of [PROJECT_PATH, BARE_PATH]) {
      await resetProjectPanes(page.request, path);
    }
    // Its checks are running: Review says it goes on by itself. Seeded each time, the server takes back a run nobody holds.
    const seeded = await page.request.post(`${E2E_BASE}/api/test/tasks/${ids[STUCK]}/checks`, { data: { state: "running" } });
    expect(seeded.ok(), await seeded.text()).toBe(true);
  });

  test.afterAll(async ({ request }) => {
    if (topicId) await deleteTopic(request, topicId);
    if (bareTopicId) await deleteTopic(request, bareTopicId);
    removeTmpDir(PROJECT_PATH);
    removeTmpDir(BARE_PATH);
  });

  test("a technical wait stays inside its version, a person's does not", async ({ page }) => {
    await openBoard(page);
    const card = versionCard(page, VERSION);
    await whileChecksRun(page, async () => {
      await expect(card.getByTestId("goal-technical")).toContainText("1", { timeout: 2_500 });
      await expect(card.getByTestId("goal-waiting")).toContainText("1", { timeout: 2_500 });
      await expect(columns(page).getByText(ASKS)).toBeVisible({ timeout: 2_500 });
      await expect(columns(page).getByText(STUCK)).toHaveCount(0, { timeout: 2_500 });
    });
    await card.click();
    await whileChecksRun(page, () => expect(page.getByTestId("goal-technical-list").getByText(STUCK)).toBeVisible({ timeout: 2_500 }));
  });

  test("on a phone the two waits line up and the proposals chip is whole", async ({ page }) => {
    await stubTriage(page);
    await openBoard(page);
    await page.setViewportSize({ width: 375, height: 812 });
    const card = versionCard(page, VERSION);
    // Both read in one frame, and compared outside the retry: two chips out of line fail at once.
    let lines: number[][] = [];
    await whileChecksRun(page, async () => {
      await expect(card.getByTestId("goal-technical")).toContainText("1", { timeout: 2_500 });
      await expect(card.getByTestId("goal-waiting")).toContainText("1", { timeout: 2_500 });
      lines = await card.evaluate((el) => ["goal-waiting", "goal-technical"].flatMap((id) => {
        const box = el.querySelector(`[data-testid="${id}"]`)?.getBoundingClientRect();
        return box ? [[box.y, box.height]] : [];
      }), undefined, { timeout: 2_500 });
      expect(lines).toHaveLength(2);
    });
    const [waiting, technical] = lines;
    expect(technical).toEqual(waiting);
    // A phone's filters are in the sheet of the bar, the proposals among them.
    await openBoardSheet(page);
    const chip = (await page.getByTestId("board-proposals").boundingBox())!;
    expect(chip.x).toBeGreaterThanOrEqual(0);
    expect(chip.x + chip.width).toBeLessThanOrEqual(375);
    await page.getByTestId("board-proposals").click();
    await expect(page.getByTestId("triage-panel")).toBeVisible();
    await expect(page.getByTestId("board-filters-sheet")).toHaveCount(0);
  });

  test("«no version» counts the loose card and filters on it", async ({ page }) => {
    await openBoard(page);
    const chip = await boardCommand(page, "board-unversioned");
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
    // The loose card has no version and says nothing. A search takes the cards out of their versions: the one it finds says its own.
    await expect(columns(page).getByText(LOOSE)).toBeVisible();
    await expect(columns(page).getByTestId("card-version")).toHaveCount(0);
    await (await boardCommand(page, "filter-token-input")).fill(NOTES);
    await expect(columns(page).getByText(NOTES)).toBeVisible();
    await expect(columns(page).getByTestId("card-version")).toHaveText([NEXT]);
  });

  test("each choice of the triage is applied, proposed or off, from the board settings", async ({ page }) => {
    await stubTriage(page);
    let sent: Partial<TriageModes> | null = null;
    await page.route(/\/api\/boards\/[^/]+\/workflow$/, async (route) => {
      if (route.request().method() !== "PUT") return route.fallback();
      sent = (route.request().postDataJSON() as { triage: Partial<TriageModes> }).triage;
      await route.fulfill({ json: {} });
    });
    await openBoard(page);
    await openBoardSettings(page);
    await page.getByTestId("board-settings-menu").getByText("Questa board", { exact: true }).last().click();
    const off = page.getByTestId("triage-mode-duplicate-off");
    await off.click();
    await expect(off).toHaveAttribute("aria-checked", "true");
    expect(sent).toEqual({ duplicate: "off" });
  });

  test("an accepted proposal moves the card and its row stays readable", async ({ page }) => {
    await stubTriage(page);
    await openBoard(page);
    await (await boardCommand(page, "board-proposals")).click();
    const row = page.getByTestId("triage-row");
    await expect(row.getByTestId("triage-reason")).toHaveText("Its title is in the notes of 1.5");
    await row.getByTestId("triage-accept").click();
    await expect(row).toHaveAttribute("data-state", "applied");
    await expect(row).toContainText(LOOSE);
    await expect(row).toContainText(NEXT);
    await expect(row.getByTestId("triage-undo")).toBeVisible();
    await expect(columns(page).getByText(LOOSE)).toHaveCount(0);
    await expect(await boardCommand(page, "board-unversioned")).toContainText("0");
  });

  test("«no version» left on does not empty the board of a project without versions", async ({ page }) => {
    await openBoard(page, BARE_PATH);
    await showOnBoard(page, "Tutti i progetti");
    await (await boardCommand(page, "board-unversioned")).click();
    await closeBoardSheet(page);
    await expect(columns(page).getByText(ASKS)).toHaveCount(0);
    await showOnBoard(page, "Questo progetto");
    await expect(columns(page).getByText(BARE_CARD)).toBeVisible();
    await openBoardSheet(page);
    await expect(page.getByTestId("board-unversioned")).toHaveCount(0);
  });

  test("in the open card a wait is said once, by the chain", async ({ page, request }) => {
    const linked = await request.patch(`${E2E_BASE}/api/boards/${PROJECT_ID}/tasks/${ids[NOTES]}`, { data: { blockedByTaskId: ids[STUCK] } });
    expect(linked.ok()).toBe(true);
    await openBoard(page);
    await versionCard(page, NEXT).click();
    // The panel names the card twice, among the waits and among the cards to look at: the waits say what it waits for.
    await page.getByTestId("goal-panel").getByTestId("goal-technical-list").getByText(NOTES).click();
    const drawer = page.getByTestId("task-detail-drawer");
    await expect(drawer.getByTestId("card-chain-before")).toContainText(STUCK);
    await expect(drawer.getByTestId("task-blocked-by-chip")).toHaveCount(0);
    // Nor by the queue chip of the header, which names the same blocker by its id.
    await expect(drawer.getByText(`aspetta ${ids[STUCK]!.slice(0, 8)}`)).toHaveCount(0);
  });

  test("a version made only of cards with no area is dated, closed and reopened too", async ({ page, request }) => {
    const bare = projectIdForPath(BARE_PATH);
    const list = await (await request.get(`${E2E_BASE}/api/boards/${bare}/tasks`)).json() as { tasks: { id: string; text: string }[] };
    const card = list.tasks.find((t) => t.text === BARE_CARD)!;
    const made = await request.put(`${E2E_BASE}/api/plan/big-cards`, { data: { projectId: bare, title: "Loose 1.0", branches: [{ area: null, cards: [card.id] }] } });
    // A project with no area is not in the plan tree: one area puts it there.
    expect(made.ok()).toBe(true);
    expect((await request.post(`${E2E_BASE}/api/plan/areas`, { data: { projectId: bare, name: "App" } })).ok()).toBe(true);
    await openBoard(page, BARE_PATH);
    await versionCard(page, "Loose 1.0").click();
    const panel = page.getByTestId("goal-panel");
    const stored = async () => {
      const res = await request.get(`${E2E_BASE}/api/plan/big-cards?projectId=${bare}`);
      return ((await res.json()) as { bigCards: { closed?: boolean; targetDate?: string }[] }).bigCards[0]!;
    };
    await panel.getByTestId("goal-date").getByRole("button").click();
    await page.getByRole("dialog").getByRole("button", { name: /\b28 /i }).first().click();
    await expect.poll(async () => (await stored()).targetDate ?? "").toMatch(/-28$/);
    await panel.getByTestId("goal-close-version").click();
    await page.getByRole("dialog").getByRole("button", { name: /Chiudi versione|Close version/ }).click();
    await expect(panel.getByTestId("goal-closed")).toBeVisible();
    await panel.getByTestId("goal-reopen").click();
    await expect.poll(async () => (await stored()).closed ?? false).toBe(false);
  });
});
