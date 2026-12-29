/**
 * board-work-countdown.spec.ts - the time of work in progress against its estimate, and its exact weight.
 *
 * WHY. A card in progress says where it stands against its estimate (from the cards
 * its project already closed, raised once at three quarters) and how heavy its session is (the
 * provider's own context share, the room before compaction, the sub-agents it
 * launched). Unit tests pin the arithmetic; this spec shows the one thing they
 * cannot: the number on the card goes DOWN as the work goes on, on the board
 * a person looks at, at the four widths and in both themes.
 *
 * The feed, the live context and the sub-agent rows are answered here (the
 * edge of the system), over a card, a topic and five closed cards seeded
 * through the real API, so the board, the drawer and the chips are the app's.
 * The video is the proof for the countdown; the screenshots are the proof for
 * the layout.
 *
 * @covers KANBAN-63, KANBAN-WORK-METER-01, KANBAN-WORK-METER-03
 */
import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { hermetic } from "./fixtures/hermetic";
import { createTopic, deleteTask, deleteTopic, resetPaneStore } from "./helpers/api-fixtures";
import { E2E_BASE } from "./helpers/test-server";
import { openTopic } from "./helpers";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { projectIdForPath } from "../../shared/board";
import { VIDEO_ON } from "./video-evidence";
import { openChatWork } from "./helpers/chat-work";
import { wholeAnswer } from "./helpers/whole-answer";

/** A real folder: the board of a project exists only once a chat is bound to its path. */
const PROJECT_DIR = mkdtempSync(join(tmpdir(), "work-countdown-"));
mkdirSync(PROJECT_DIR, { recursive: true });
const BOARD_ID = projectIdForPath(PROJECT_DIR);

hermetic(test);

test.use({ video: VIDEO_ON });

const MIN = 60_000;
/** Where the evidence lands: the CI uploads this folder as an artifact. */
const SHOTS = "test-results/countdown-shots";
/** What the server wrote when the card left: 24 minutes, raised once to 40 at three quarters. */
const ESTIMATE = { firstMs: 24 * MIN, reviseAtMs: 18 * MIN, revisedMs: 40 * MIN };
const WIDTHS = [375, 768, 1440, 3440] as const;

type FeedTask = Record<string, unknown> & { id: string };

test.describe("Board: countdown and weight of work in progress", () => {
  test.describe.configure({ timeout: 120_000, mode: "serial" });

  const stamp = Date.now();
  const created: string[] = [];
  let topicId = "";
  let runningId = "";
  let sessionKey = "";
  /** Agent time of the running card, ms: grows between feed reads. */
  let runningMs = 5 * MIN;
  /** Where the feed says the card is. */
  let stage: "working" | "failed" | "delivered" | "closed" = "working";

  async function seed(request: APIRequestContext, text: string, status: string): Promise<string> {
    const res = await request.post(`${E2E_BASE}/api/boards/${BOARD_ID}/tasks`, { data: { text, status } });
    expect(res.ok(), `the board API refused to seed "${text}": ${await res.text()}`).toBe(true);
    const { id } = (await res.json()) as { id: string };
    created.push(id);
    return id;
  }

  test.beforeAll(async ({ request }) => {
    const topic = await createTopic(request, `countdown-${stamp}`, { projectPath: PROJECT_DIR });
    topicId = topic.id;
    for (let i = 0; i < 5; i++) await seed(request, `Ship the invoice export ${i}`, "todo");
    runningId = await seed(request, "Write the quarterly sales report", "in_progress");
    const topics = (await (await request.get(`${E2E_BASE}/api/topics`, { ignoreHTTPSErrors: true })).json()) as { topics: Record<string, { sessionKey?: string }> };
    sessionKey = topics.topics[topicId]?.sessionKey ?? "";
    expect(sessionKey, "the seeded topic has no session key").not.toBe("");
  });

  test.afterAll(async ({ request }) => {
    for (const id of created) await deleteTask(request, BOARD_ID, id).catch(() => {});
    if (topicId) await deleteTopic(request, topicId).catch(() => {});
  });

  const stages: Record<"working" | "failed" | "delivered" | "closed", () => Record<string, unknown>> = {
    working: () => ({ status: "in_progress", assignedTopicId: topicId, workSince: new Date().toISOString(), estimate: ESTIMATE }),
    // A failed card is parked in Backlog, with no agent on it.
    failed: () => ({ status: "backlog", dispatchState: "failed", dispatchError: "The provider answered with an error twice", assignedTopicId: null, topicId, estimate: ESTIMATE }),
    // Handed over, its column not moved yet.
    delivered: () => ({ status: "in_progress", dispatchState: "delivered", assignedTopicId: topicId, estimate: ESTIMATE }),
    // Closed, from before anybody wrote estimates.
    closed: () => ({ status: "done", assignedTopicId: null, topicId, estimate: undefined }),
  };
  // The server derived its reason from the seeded row: it holds for a card nobody works on, not for this one.
  const clock = () => ({ queueReason: undefined, ...stages[stage]() });
  /** What the provider measured on the session, in tokens of a 1M window. */
  let contextTokens = 300_000;

  /** The feed as the server sends it, with the closed cards' times, and the running card on its topic and clock. */
  async function answerFeed(page: Page): Promise<void> {
    await page.route(/\/api\/all-boards\/tasks(\?|$)/, async (route) => {
      const body = (await (await wholeAnswer(route)).json()) as { tasks: FeedTask[] };
      let closed = 0;
      const tasks = body.tasks.map((t) => {
        if (t.id === runningId) {
          return { ...t, agentMs: runningMs, ...clock(), agentTokens: 180_000, agentCostCents: 240, subtaskCount: 0, subtaskDoneCount: 0 };
        }
        if (created.includes(t.id) && t.id !== runningId) return { ...t, status: "done", agentMs: (10 + 5 * closed++) * MIN };
        return t;
      });
      await route.fulfill({ json: { ...body, tasks } });
    });
    // The drawer reads its card on its own: same figures as the feed.
    await page.route(new RegExp(`/api/(all-boards|boards/[^/]+)/tasks/${runningId}(\\?.*)?$`), async (route) => {
      if (route.request().method() !== "GET") return route.continue();
      const body = (await (await route.fetch()).json()) as Record<string, unknown>;
      const own = { agentMs: runningMs, ...clock(), agentTokens: 180_000, agentCostCents: 240 };
      const inner = body.task as Record<string, unknown> | null | undefined;
      await route.fulfill({ json: inner ? { ...body, task: { ...inner, ...own } } : { ...body, ...own } });
    });
    // What the provider measured on the session: 30% of a 1M window.
    await page.route(/\/api\/context\/live\?/, (route) => route.fulfill({
      json: { context: { usage: { used: contextTokens, size: 1_000_000 }, percent: contextTokens / 10_000, level: "critical", reason: "cost", estimated: false, model: "claude-sonnet-5" } },
    }));
    // One sub-agent working for the card's chat.
    await page.route(/\/api\/live-work(\?|$)/, (route) => route.fulfill({
      json: {
        agents: [{
          kind: "agent", id: "child-1", name: "Reviewer", runtime: "cli", state: "working", preview: "Bash: bun test",
          startedAt: new Date(Date.now() - 4 * MIN).toISOString(), parentTopicId: topicId, estimate: { firstMs: 12 * MIN, reviseAtMs: null, revisedMs: null },
          weight: { usedTokens: 90_000, windowTokens: 1_000_000, estimated: false, billableTokens: 40_000, cacheReadTokens: 0, costCents: 30 },
        }],
      },
    }));
  }

  async function openBoard(page: Page): Promise<void> {
    await answerFeed(page);
    await resetPaneStore(page.request, ["__board__"]);
    await page.goto("/");
    await page.waitForSelector('[aria-label="Topics sidebar"]', { state: "visible", timeout: 20_000 });
    // On a phone the sidebar tile is not there: the pane store already opens the board.
    const tile = page.locator('[data-pane-id="__board__"]').first();
    if (await tile.isVisible({ timeout: 3_000 }).catch(() => false)) await tile.click();
    await expect(page.locator(`[data-task-card="${runningId}"]`)).toBeVisible({ timeout: 20_000 });
  }

  /** On a phone the sidebar is a sheet over the board: the sidebar shortcut folds it away. */
  async function foldSidebar(page: Page, width: number): Promise<void> {
    const sidebar = page.locator('[aria-label="Topics sidebar"]');
    if (width >= 800 || (await sidebar.getAttribute("data-drawer")) !== "open") return;
    await page.keyboard.press("ControlOrMeta+b");
    await expect(sidebar).toHaveAttribute("data-drawer", "closed", { timeout: 5_000 });
  }

  const minutesLeft = async (page: Page): Promise<number> => {
    const el = page.locator(`[data-task-card="${runningId}"]`).getByTestId("work-line-note");
    const text = (await el.textContent()) ?? "";
    return Number(/(\d+)/.exec(text)?.[1] ?? NaN);
  };

  test("the number on the card goes down as the work goes on", async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await openBoard(page);
    const card = page.locator(`[data-task-card="${runningId}"]`);
    // 24 min at departure, five minutes of work are behind: about 19 to go.
    const line = card.getByTestId("work-line");
    await expect(line).toHaveAttribute("data-state", "working");
    await expect(line).not.toHaveAttribute("data-revised", "true");
    await expect(card.getByTestId("work-line-spent")).toHaveText("5");
    const first = await minutesLeft(page);
    expect(first).toBe(19);
    // On the face, only what a glance can act on: the child it launched, not a context at 30%, which is in the hover.
    await expect(card.getByTestId("card-children")).toHaveText("1");
    await expect(card.getByTestId("context-share")).toHaveCount(0);
    await expect(line).toHaveAttribute("title", /Contesto 30% \(300k\)/);
    await expect(card.getByTestId("card-live-weight")).toHaveCount(0);
    // Ten more minutes of work reach the card through the feed: the countdown drops, it never rises.
    for (const advance of [5, 5]) {
      runningMs += advance * MIN;
      // The board reads the feed again, as it does when the app is reopened.
      await openBoard(page);
      await expect.poll(() => minutesLeft(page), { timeout: 15_000 }).toBeLessThan(first);
    }
    await expect.poll(() => minutesLeft(page), { timeout: 15_000 }).toBe(9);
    // Past three quarters the figure is raised, once, and the card says so.
    runningMs = 30 * MIN;
    await openBoard(page);
    await expect(line).toHaveAttribute("data-revised", "true", { timeout: 15_000 });
    await expect(line).not.toHaveAttribute("data-over", "true");
    // Both figures and both marks, and only the stretch past the first estimate in amber.
    await expect(line).toContainText("24");
    await expect(line).toContainText("40 min");
    await expect(line.locator('[data-part="first"], [data-part="mark"], [data-part="late"]')).toHaveCount(3);
    await expect.poll(() => minutesLeft(page), { timeout: 15_000 }).toBe(10);
    // Past the raised figure too, the card is late and says by how much: the figure never moves again.
    runningMs = 45 * MIN;
    await openBoard(page);
    await expect(line).toHaveAttribute("data-over", "true", { timeout: 15_000 });
    await expect.poll(() => minutesLeft(page), { timeout: 15_000 }).toBe(5);
    await card.screenshot({ path: `${SHOTS}/card-over-1440.png` });
    runningMs = 30 * MIN;
  });

  test("a card that failed is parked in Backlog with a red dot where it stopped", async ({ page }) => {
    stage = "failed";
    runningMs = 14 * MIN;
    try {
      await page.setViewportSize({ width: 1440, height: 900 });
      await openBoard(page);
      const card = page.locator(`[data-task-card="${runningId}"]`);
      const line = card.getByTestId("work-line");
      await expect(line).toHaveAttribute("data-state", "failed");
      const [r, g, b] = await line.locator('[data-part="now"]').evaluate((el) => {
        const px = Object.assign(document.createElement("canvas"), { width: 1, height: 1 }).getContext("2d")!;
        px.fillStyle = getComputedStyle(el).backgroundColor;
        px.fillRect(0, 0, 1, 1);
        return [...px.getImageData(0, 0, 1, 1).data];
      });
      expect(r, `rgb ${r} ${g} ${b}`).toBeGreaterThan(2 * Math.max(g, b));
      // One word for it, on the line, and the reason under it.
      await expect(card.getByText("fallito", { exact: true })).toHaveCount(1);
      await expect(card.getByTestId("card-dispatch-error")).toHaveText("The provider answered with an error twice");
      await card.scrollIntoViewIfNeeded();
      await card.screenshot({ path: `${SHOTS}/card-failed-1440.png` });
    } finally {
      stage = "working";
      runningMs = 30 * MIN;
    }
  });

  test("a delivered card is finished, not stopped; a closed one with no estimate says so in its panel", async ({ page }) => {
    try {
      await page.setViewportSize({ width: 1440, height: 900 });
      stage = "delivered";
      runningMs = 14 * MIN;
      await openBoard(page);
      const card = page.locator(`[data-task-card="${runningId}"]`);
      await expect(card.getByTestId("work-line")).toHaveAttribute("data-state", "done");
      await expect(card.getByTestId("work-line-note")).toHaveText("10 min in meno");
      await expect(card.getByText(/fermo/)).toHaveCount(0);

      stage = "closed";
      await openBoard(page);
      await expect(card.getByTestId("work-line")).toHaveCount(0);
      await card.dispatchEvent("click");
      const drawer = page.getByTestId("task-detail-drawer");
      await drawer.getByTestId("task-details-toggle").click();
      const time = drawer.getByTestId("task-time");
      await expect(time).toContainText("Questo lavoro è partito senza una stima.");
      await expect(time.getByTestId("work-line-spent")).toHaveText("14 min");
      await expect(time.locator("[data-part]")).toHaveCount(0);
      await page.screenshot({ path: `${SHOTS}/drawer-closed-no-estimate.png` });
    } finally {
      stage = "working";
      runningMs = 30 * MIN;
    }
  });

  test("the drawer weighs the session exactly and counts the child in", async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await openBoard(page);
    await page.locator(`[data-task-card="${runningId}"]`).click();
    // The usage sits in the details panel, closed by default.
    await page.getByTestId("task-details-toggle").click();
    const weight = page.getByTestId("session-weight");
    await expect(weight).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId("session-weight-context")).toContainText("30%");
    // Room before compaction, in the hover: from the shared threshold, 90% of 1M minus the 300k in use.
    await expect(weight.locator("li", { has: page.getByTestId("session-weight-context") })).toHaveAttribute("title", /600k/);
    await expect(page.getByTestId("session-weight-tokens")).toHaveText("180k");
    // The sub-agent with its own line, the row its chat shows.
    const agents = page.getByTestId("task-agents");
    await expect(agents.getByTestId("subagent-row")).toHaveCount(1);
    await expect(agents.getByTestId("work-line")).toHaveAttribute("aria-label", /^4 min di 12 min, ancora ~8 min$/);
    await agents.scrollIntoViewIfNeeded();
    await page.getByTestId("task-detail-drawer").screenshot({ path: `${SHOTS}/panel-usage-1440.png` });
  });

  test("a second attempt, a cut where the first one stopped, and a context that asks for attention", async ({ page }) => {
    const before = stages.working;
    stages.working = () => ({ ...before(), dispatchAttempts: 2, workCuts: [9 * MIN] });
    contextTokens = 780_000;
    runningMs = 14 * MIN;
    try {
      await page.setViewportSize({ width: 1440, height: 900 });
      await openBoard(page);
      const card = page.locator(`[data-task-card="${runningId}"]`);
      await expect(card.getByTestId("card-attempts")).toHaveText("2° tentativo");
      await expect(card.getByTestId("context-share")).toHaveText("78%");
      const [spent, resumed] = await Promise.all(["spent", "resumed"].map((part) => card.locator(`[data-part="${part}"]`).boundingBox()));
      expect(resumed!.x - (spent!.x + spent!.width), "the gap between the two attempts").toBeCloseTo(3, 0);
      await card.screenshot({ path: `${SHOTS}/card-resumed-1440.png` });
    } finally {
      stages.working = before;
      contextTokens = 300_000;
      runningMs = 30 * MIN;
    }
  });

  test("a stopped card says so once: the line that it is stopped, the chip why", async ({ page }) => {
    const before = stages.working;
    stages.working = () => ({ ...before(), workSince: undefined, queueReason: { kind: "no_agent", tone: "stalled", key: "board.queue.noAgent.minutes", params: { n: 7 } } });
    try {
      await page.setViewportSize({ width: 1440, height: 900 });
      await openBoard(page);
      const card = page.locator(`[data-task-card="${runningId}"]`);
      await expect(card.getByTestId("work-line-note")).toHaveText("fermo");
      await expect(card.getByTestId("queue-reason-chip")).toHaveText("nessun agente da 7 min");
      await card.screenshot({ path: `${SHOTS}/card-stopped-1440.png` });
    } finally {
      stages.working = before;
    }
  });

  for (const scheme of ["light", "dark"] as const) {
    for (const width of WIDTHS) {
      test(`card at ${width}px, ${scheme} theme`, async ({ page }) => {
        await page.emulateMedia({ colorScheme: scheme });
        await page.setViewportSize({ width, height: width < 800 ? 812 : 900 });
        await openBoard(page);
        const card = page.locator(`[data-task-card="${runningId}"]`);
        await expect(card.getByTestId("work-line")).toBeVisible();
        await foldSidebar(page, width);
        await card.scrollIntoViewIfNeeded();
        // Nothing the card draws may spill out of the card, at any width.
        const box = await card.boundingBox();
        const chips = await card.locator('[data-testid="work-line"], [data-testid="card-children"]').evaluateAll(
          (els) => els.map((e) => e.getBoundingClientRect().right),
        );
        expect(box).not.toBeNull();
        for (const right of chips) expect(right).toBeLessThanOrEqual((box as { x: number; width: number }).x + (box as { x: number; width: number }).width + 1);
        await page.screenshot({ path: `${SHOTS}/card-${width}-${scheme}.png` });
      });
    }
  }

  /** The layout rule: the text of the card never collapses to a letter per line and the work row never leaves the card. */
  for (const cardWidth of [200, 300, 420]) {
    test(`work row keeps the card readable at a card width of ${cardWidth}px`, async ({ page }) => {
      await page.setViewportSize({ width: 1440, height: 900 });
      await openBoard(page);
      const card = page.locator(`[data-task-card="${runningId}"]`);
      await expect(card.getByTestId("work-line")).toBeVisible();
      await card.evaluate((el, w) => { (el as HTMLElement).style.width = `${w}px`; (el as HTMLElement).style.maxWidth = `${w}px`; }, cardWidth);
      const measure = await card.getByTestId("card-measure").locator("> span").first().boundingBox();
      expect(measure, "the description block of the card is not drawn").not.toBeNull();
      expect((measure as { width: number }).width, "the description block is squeezed to a column of letters").toBeGreaterThan(120);
      // Under 14rem of meter the first figure leaves the words, never the line.
      const line = card.getByTestId("work-line");
      const lineWidth = (await line.boundingBox())!.width;
      await expect(line.locator(".meter-first-figure")).toBeVisible({ visible: lineWidth > 224 });
      await expect(line.locator('[data-part="first"]')).toBeVisible();
      expect(await line.evaluate((el) => el.scrollWidth <= el.clientWidth), "the figures run out of the card").toBe(true);
      await card.screenshot({ path: `${SHOTS}/card-width-${cardWidth}.png` });
      const fits = await card.getByTestId("card-work-row").evaluate((el) => el.scrollWidth <= el.clientWidth);
      expect(fits, "the countdown and weight row runs past the card's edge").toBe(true);
    });
  }

  /** The same running card, drawn on every other surface the countdown and the weight reach. */
  for (const scheme of ["light", "dark"] as const) {
    for (const width of WIDTHS) {
      test(`surfaces at ${width}px, ${scheme} theme`, async ({ page }) => {
        await page.emulateMedia({ colorScheme: scheme });
        await page.setViewportSize({ width, height: width < 800 ? 812 : 900 });
        // A chat of its own, outside any project group, so the sidebar lists it at the top level.
        const chatTopic = await createTopic(page.request, `countdown-chat-${stamp}-${width}-${scheme}`);
        const chatTopicId = chatTopic.id;
        // The chat's own strip reads its children from this route.
        await page.route(new RegExp(`/api/topics/${chatTopicId}/live-work$`), (route) => route.fulfill({
          json: {
            rows: [{
              kind: "agent", id: "child-1", name: "Reviewer", runtime: "cli", state: "working", preview: "Bash: bun test",
              startedAt: new Date(Date.now() - 4 * MIN).toISOString(), estimate: { firstMs: 12 * MIN, reviseAtMs: null, revisedMs: null },
              weight: { usedTokens: 90_000, windowTokens: 1_000_000, estimated: false, billableTokens: 40_000, cacheReadTokens: 0, costCents: 30 },
            }],
          },
        }));
        await openBoard(page);
        // Sidebar: the board counts and the running line.
        const sidebar = page.locator('[aria-label="Topics sidebar"]');
        if (await sidebar.isVisible()) await sidebar.screenshot({ path: `${SHOTS}/sidebar-${width}-${scheme}.png` });
        await foldSidebar(page, width);
        // Drawer with the exact weight and the sum of the children.
        // On a phone the sidebar sheet lies over the board: the card is opened by its own click event.
        await page.locator(`[data-task-card="${runningId}"]`).dispatchEvent("click");
        const drawer = page.getByTestId("task-detail-drawer");
        await expect(drawer).toBeVisible({ timeout: 15_000 });
        await drawer.getByTestId("task-details-toggle").click();
        await expect(page.getByTestId("session-weight")).toBeVisible({ timeout: 15_000 });
        // The card and its panel say the same time.
        await expect(drawer.getByTestId("task-time").getByTestId("work-line-spent")).toHaveText("30");
        await page.screenshot({ path: `${SHOTS}/drawer-${width}-${scheme}.png` });
        // Bell: the list of what waits and what works.
        await page.keyboard.press("Escape");
        const bell = page.getByTestId("inbox-button").first();
        if (await bell.isVisible().catch(() => false)) {
          await bell.click();
          // The panel comes in its own chunk: before it, the picture is of the loading lines.
          await expect(page.getByTestId("inbox-tab-now")).toBeVisible({ timeout: 15_000 });
          await expect(page.locator('[data-testid="inbox-empty"], [data-bell-group], [data-testid="inbox-quiet"]').first()).toBeVisible({ timeout: 15_000 });
          await page.screenshot({ path: `${SHOTS}/bell-${width}-${scheme}.png` });
          await page.keyboard.press("Escape");
        }
        // The parent chat, with the sub-agent row under it (the phone at 375 included).
        // The topic helper reloads and picks the chat from the sidebar: the sheet comes back first.
        if (width < 800 && (await sidebar.getAttribute("data-drawer")) === "closed") await page.keyboard.press("ControlOrMeta+b");
        await openTopic(page, new RegExp(chatTopic.name));
        // The sub-agents live in the chat's work: a panel on a wide chat, a sheet on a narrow one.
        const strip = (await openChatWork(page)).getByTestId("subagents-strip");
        await expect(strip).toBeVisible({ timeout: 15_000 });
        // On the phone the row keeps the name and the time left: no line, no preview.
        if (width < 768) {
          await expect(strip.getByTestId("work-time-left")).toHaveAttribute("title", /^4 min di 12 min/);
          await expect(strip.getByTestId("work-line")).toHaveCount(0);
        } else {
          await expect(strip.getByTestId("work-line")).toHaveAttribute("aria-label", /^4 min di 12 min/);
        }
        await expect(strip.getByTestId("context-share")).toHaveCount(0);
        await page.screenshot({ path: `${SHOTS}/chat-subagents-${width}-${scheme}.png` });
        await deleteTopic(page.request, chatTopicId).catch(() => {});
      });
    }
  }
});
