/**
 * THREE STATES OF WORK, ONE PER MEANING, SIDE BY SIDE (BGVIS-10).
 *
 * Until now a chat whose turn was over and that waited on a sub-agent drew the
 * same blue loader as a chat that writes, the Board tab drew one generic loader
 * for "something is in progress", and a sub-agent waiting on its own work was a
 * grey clock. The model now: `working` (blue, the shape of the action),
 * `pending` (indigo, the slow `sync` orbit: it waits on something that is NOT
 * you) and `waiting` (amber, still: your turn).
 *
 * One frame shows the three at once:
 *   - chat A writes (a turn open): `working` on its row and its tab;
 *   - chat B's turn is closed and waits on a sub-agent: `pending`, and its
 *     sub-agents strip draws a child at work (`working`), one waiting on its own
 *     work (`pending`) and one waiting for you (`waiting`);
 *   - chat C is parked on a question: `waiting`;
 *   - the Board tab says three numbers with no zeros: needs you, working, pending.
 *
 * The same frame shows B's background-work line (indigo: its turn is closed).
 * In the menu's System level the agents row says that C waits for you, and its
 * level lists A and B at work.
 *
 * Two more surfaces, each with one subject at work and one that waits:
 *   - the Agents pane: an agent session reading (`working`) and one sitting on
 *     `wait_for_agent` (`pending`, with its reason: a sub-agent), from the
 *     server's `stream:action` frame, counted apart from the one at work;
 *   - a project window: a running process's log (`working`, next to Stop) and
 *     the project's chat waiting on its sub-agent (`pending`).
 *
 * Mocked at the boundary only: the attention frames on the socket
 * (`routeWebSocket` via `interceptWebSocket`), the stream registry poll
 * (`/api/topics/streaming`), B's live work (`/api/topics/:id/live-work`) and the
 * dispatch/checks fields of three real cards in the board feed.
 *
 * @covers BGVIS-10, STATUS-VISUAL-01a
 */
import { expect, type Page } from "@playwright/test";
import { test } from "./fixtures/chat.fixture";
import { hermetic } from "./fixtures/hermetic";
import { goToApp } from "./helpers";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { createTopic, deleteTopic, resetPaneStore, seedProjectInnerChats, seedProjectPane, waitForPaneStoreQuiet } from "./helpers/api-fixtures";
import { interceptWebSocket } from "./helpers/ws-helpers";
import { attentionUpdated, stageAttention } from "./helpers/attention";
import { E2E_BASE, canonicalTmpRoot } from "./helpers/test-server";
import { openSystemLevel } from "./helpers/open-perf-panel";
import { removeTmpDir } from "./helpers/file-project";
import { videoIfAllowed } from "./helpers/recording";
import { openChatWork } from "./helpers/chat-work";
import { fetchWhole } from "./helpers/whole-answer";

hermetic(test);
test.use({ video: videoIfAllowed("on") });

const STAMP = Date.now();
const NAME = { working: `E2E-Lavora-${STAMP}`, pending: `E2E-Aspetta-${STAMP}`, waiting: `E2E-ServeTe-${STAMP}` };

type Card = { id: string; status: string };

async function createCard(page: Page, text: string, status: string): Promise<Card> {
  const res = await page.request.post(`${E2E_BASE}/api/boards/_none/tasks`, { data: { text, status } });
  expect(res.ok(), await res.text()).toBe(true);
  return (await res.json()) as Card;
}

async function sessionKeyOf(page: Page, topicId: string): Promise<string> {
  const res = await page.request.get(`${E2E_BASE}/api/topics`);
  const { topics } = (await res.json()) as { topics: Record<string, { id: string; sessionKey: string }> };
  const key = Object.values(topics).find((t) => t.id === topicId)?.sessionKey;
  expect(key, "the topic has no session key").toBeTruthy();
  return key!;
}

const WIDTHS = [[1440, 900], [3440, 1440], [768, 1024], [375, 812]] as const;

/**
 * One frame of the visual proof. The pointer goes to an empty corner first: a
 * tab under the pointer swaps its signal for its close ring (`index.css`,
 * `[role='tab']:hover > .tab-slot`), so the tab clicked last would be drawn
 * with a grey ring instead of its loader.
 */
async function shoot(page: Page, width: number, height: number, file: string): Promise<void> {
  await page.mouse.move(Math.round(width * 0.6), height - 4);
  await page.screenshot({ path: test.info().outputPath(file), type: "jpeg", quality: 80 });
}

test("loader states: working, pending and needs-you side by side, the Board tab with its three numbers, the sub-agents strip", async ({ page }) => {
  test.setTimeout(120_000);
  const ids: string[] = [];
  const cards: Card[] = [];
  try {
    const working = await createTopic(page.request, NAME.working);
    const pending = await createTopic(page.request, NAME.pending);
    const waiting = await createTopic(page.request, NAME.waiting);
    ids.push(working.id, pending.id, waiting.id);
    // One message in B: the background-work line is the tail of its transcript, an empty chat has none.
    const seeded = await page.request.post(`${E2E_BASE}/api/topics/${pending.id}/system-message`, { data: { content: "Avvio la build e un sottoagente che verifica il render." } });
    expect(seeded.ok(), await seeded.text()).toBe(true);
    const keys = {
      working: await sessionKeyOf(page, working.id),
      pending: await sessionKeyOf(page, pending.id),
      waiting: await sessionKeyOf(page, waiting.id),
    };
    // Three real cards: one in review (it needs you), one in progress with its
    // agent at work, one in progress past its agent waiting on its checks.
    const review = await createCard(page, `E2E-Review-${STAMP}`, "review");
    const atWork = await createCard(page, `E2E-AlLavoro-${STAMP}`, "in_progress");
    const checks = await createCard(page, `E2E-Controlli-${STAMP}`, "in_progress");
    const deferred = await createCard(page, `E2E-Rinviata-${STAMP}`, "todo");
    cards.push(review, atWork, checks, deferred);

    // The feed as the server sends it, with the dispatch and checks of the two
    // cards in progress set as the server writes them.
    await page.route((url) => url.pathname === "/api/all-boards/tasks", async (route) => {
      const res = await fetchWhole(route);
      const body = (await res.json()) as { tasks: Record<string, unknown>[] };
      body.tasks = body.tasks.map((t) => {
        if (t.id === atWork.id) return { ...t, dispatchState: "working" };
        if (t.id === checks.id) return { ...t, dispatchState: null, checksState: "running" };
        // Deferred on a condition, with no queue reason so its own chip is drawn.
        if (t.id === deferred.id) return { ...t, dispatchState: "waiting", queueReason: null };
        return t;
      });
      await route.fulfill({ response: res, json: body });
    });
    // A turn open for A (answering) and for C (parked on a question); B has none.
    await page.route("**/api/topics/streaming", (route) => route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        sessions: [
          { topicId: working.id, sessionKey: keys.working, state: "streaming" },
          { topicId: waiting.id, sessionKey: keys.waiting, state: "waiting" },
        ],
      }),
    }));
    // B's sub-agents: one at work, one waiting on its own work, one waiting for you.
    const now = new Date().toISOString();
    await page.route(`**/api/topics/${encodeURIComponent(pending.id)}/live-work`, (route) => route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        rows: [
          { kind: "agent", id: `e2e-child-work-${STAMP}`, name: "Verifica render", runtime: "cli", state: "working", preview: "Legge i file del client", startedAt: now },
          { kind: "agent", id: `e2e-child-await-${STAMP}`, name: "Build release", runtime: "cli", state: "awaiting", preview: "", startedAt: now },
          { kind: "agent", id: `e2e-child-ask-${STAMP}`, name: "Migrazione", runtime: "cli", state: "waiting", preview: "Chiede un permesso", startedAt: now },
        ],
      }),
    }));

    const ws = await interceptWebSocket(page, /\/ws(?:\?|$)/);
    await resetPaneStore(page.request, [working.id, waiting.id, pending.id]);
    await page.setViewportSize({ width: 1440, height: 900 });
    await goToApp(page);
    await page.keyboard.press("Escape");

    const since = new Date().toISOString();
    await stageAttention(ws, attentionUpdated(`topic:${working.id}`, { state: "working" }));
    await stageAttention(ws, attentionUpdated(`topic:${pending.id}`, {
      state: "working",
      // A sub-agent and a build its closed turn left running: the build is the background-work line's.
      background: [
        { id: "sub-1", kind: "subagent", label: "Verifica render", startedAt: since },
        { id: "bash-1", kind: "bash", label: "bun run build", startedAt: since },
      ],
    }));
    await stageAttention(ws, attentionUpdated(`topic:${waiting.id}`, { state: "needs-you", reason: "question", detail: "Procedo con la migrazione?" }));
    await stageAttention(ws, attentionUpdated(`task:${review.id}`, { state: "needs-you", reason: "review" }));

    // The global board as a tab next to the three chats.
    await page.evaluate(() => window.dispatchEvent(new CustomEvent("topics:open-utility", { detail: { type: "board" } })));
    // B in front: its transcript carries the sub-agents strip.
    const tabOf = (name: string) => page.locator('[role="tab"][data-pane-id]', { hasText: name });
    await expect(tabOf(NAME.pending)).toBeVisible({ timeout: 15_000 });
    await tabOf(NAME.pending).click();

    const rowOf = (name: string) => page.getByRole("treeitem", { name: new RegExp(name) }).first();
    // Rows and tabs: one state each.
    await expect(rowOf(NAME.working).locator('[data-loader-state="working"]')).toBeVisible({ timeout: 15_000 });
    await expect(rowOf(NAME.pending).locator(".state-sign[data-waiting-on]")).toHaveAttribute("data-waiting-on", "subagent", { timeout: 15_000 });
    await expect(rowOf(NAME.waiting)).toHaveAttribute("data-row-state", "needs-you", { timeout: 15_000 });
    await expect(tabOf(NAME.working).locator('[data-loader-state="working"]')).toBeVisible();
    await expect(tabOf(NAME.pending).locator('[data-loader-state="pending"]')).toBeVisible();
    // Something of it runs: the row is at work, and its words say it is not the chat that writes.
    await expect(rowOf(NAME.pending)).toHaveAttribute("data-row-state", "working");

    // The Board tab: three numbers, no generic loader.
    const boardTab = page.locator('[role="tab"][data-pane-id="__board__"]');
    await expect(boardTab).toBeVisible({ timeout: 15_000 });
    await expect(boardTab.getByTestId("tab-board-count-review")).toHaveAttribute("data-loader-state", "waiting", { timeout: 15_000 });
    await expect(boardTab.getByTestId("tab-board-count-in_progress")).toHaveAttribute("data-loader-state", "working", { timeout: 15_000 });
    await expect(boardTab.getByTestId("tab-board-count-pending")).toHaveAttribute("data-loader-state", "pending", { timeout: 15_000 });
    await expect(boardTab.getByTestId("pane-tab-slot")).toHaveAttribute("data-signal", "counts");
    // Each number at least one: the feed is shared with whatever else is on the test board.
    for (const id of ["tab-board-count-review", "tab-board-count-in_progress", "tab-board-count-pending"]) {
      expect(Number(await boardTab.getByTestId(id).getAttribute("data-count")), id).toBeGreaterThanOrEqual(1);
    }

    // The strip: working, pending (no grey clock), needs you.
    const work = await openChatWork(page);
    const strip = work.locator('[data-testid="subagent-row"]');
    await expect(strip.filter({ hasText: "Verifica render" })).toHaveAttribute("data-loader-state", "working", { timeout: 15_000 });
    const awaitingRow = strip.filter({ hasText: "Build release" });
    await expect(awaitingRow).toHaveAttribute("data-loader-state", "pending");
    await expect(awaitingRow.locator("svg.lucide-clock")).toHaveCount(0);
    await expect(awaitingRow.locator("canvas")).toHaveCount(1);
    await expect(strip.filter({ hasText: "Migrazione" })).toHaveAttribute("data-loader-state", "waiting");

    // The line of the work B's closed turn left running: the turn is closed, so it waits (indigo).
    await expect(work.getByTestId("chat-work-waits").locator('[data-loader-state="pending"]')).toBeVisible({ timeout: 15_000 });

    await boardTab.screenshot({ path: test.info().outputPath("loader-states-board-tab-1440.png") });
    // The active tab, once the pointer leaves it, draws its loader like its sidebar row, not the close ring.
    await page.mouse.move(900, 896);
    await expect(tabOf(NAME.pending).locator(".tab-slot-signal")).toHaveCSS("opacity", "1");
    // The frame at the four widths of the visual proof (D20): 1440 first, as it is now.
    for (const [width, height] of WIDTHS) {
      await page.setViewportSize({ width, height });
      // The layout redraws: one of the three loaders is on screen again before the frame.
      await expect(page.locator("[data-loader-state]:visible").first()).toBeVisible({ timeout: 15_000 });
      await shoot(page, width, height, `loader-states-${width}.jpg`);
    }

    // The board itself: the deferred card's chip and the card waiting on its checks wear the pending loader.
    await page.setViewportSize({ width: 1440, height: 900 });
    await boardTab.click();
    const board = page.getByTestId("kanban-board").first();
    await expect(board).toBeVisible({ timeout: 15_000 });
    const deferredCard = board.locator("[data-task-card]", { hasText: `E2E-Rinviata-${STAMP}` });
    await expect(deferredCard.locator('[data-testid="dispatch-chip"][data-state="waiting"]')).toHaveAttribute("data-loader-state", "pending", { timeout: 15_000 });
    await expect(board.locator("[data-task-card]", { hasText: `E2E-Controlli-${STAMP}` }).getByTestId("card-checks-running")).toHaveAttribute("data-loader-state", "pending");
    for (const [width, height] of WIDTHS) {
      await page.setViewportSize({ width, height });
      await expect(page.locator("[data-loader-state]:visible").first()).toBeVisible({ timeout: 15_000 });
      await shoot(page, width, height, `loader-states-board-${width}.jpg`);
    }

    // The System level: the agents row says one thing, that somebody waits for
    // you; who works and who waits on its own work are rows of its level.
    for (const [width, height] of WIDTHS) {
      await page.setViewportSize({ width, height });
      await page.keyboard.press("Escape");
      const system = await openSystemLevel(page);
      await expect(system.getByTestId("menu-system-agents-tail")).toHaveText(/aspetta(no)? te/, { timeout: 15_000 });
      await shoot(page, width, height, `loader-states-signals-${width}.jpg`);
      if (width === WIDTHS[0]![0]) {
        await system.getByTestId("menu-system-agents").click();
        const agents = page.getByTestId("menu-system-agents-menu");
        // Somebody waits for you, so the level opens on them; who works is one filter away.
        await expect(agents.getByTestId("awaiting-agent-row").filter({ hasText: NAME.waiting })).toBeVisible({ timeout: 15_000 });
        await agents.getByTestId("agents-jobs-filter-running").click();
        await expect(agents.getByTestId("active-agent-row").filter({ hasText: NAME.working })).toBeVisible();
        await expect(agents.getByTestId("active-agent-row").filter({ hasText: NAME.pending })).toBeVisible();
        await page.keyboard.press("Escape");
      }
    }
  } finally {
    for (const c of cards) await page.request.delete(`${E2E_BASE}/api/boards/_none/tasks/${c.id}`).catch(() => {});
    for (const id of ids) await deleteTopic(page.request, id).catch(() => {});
  }
});

test("loader states in the Agents pane: a session at work and one waiting on its wait tool", async ({ page }) => {
  test.setTimeout(120_000);
  // An always-on agent's sessions are the topics whose folder is the agent's home (`shared/agent-home.ts`).
  const root = `${canonicalTmpRoot()}/e2e-loader-agents-${STAMP}`;
  const home = `${root}/.topics/agents/jarvis`;
  mkdirSync(home, { recursive: true });
  const ids: string[] = [];
  try {
    const atWork = await createTopic(page.request, `E2E-AgenteLavora-${STAMP}`, { projectPath: home });
    const onWait = await createTopic(page.request, `E2E-AgenteAspetta-${STAMP}`, { projectPath: home });
    ids.push(atWork.id, onWait.id);
    const keys = { atWork: await sessionKeyOf(page, atWork.id), onWait: await sessionKeyOf(page, onWait.id) };

    // No real jarvis-channels registry behind the pane: the sessions list is what is under test.
    await page.route("**/api/agent-config", (route) => route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ health: { ok: true, text: "ok" }, issues: [], routes: [], agents: [] }),
    }));
    await page.route("**/api/agent-channels", (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ titles: {} }) }));
    // A turn open for both: one reads, the other sits on `wait_for_agent`.
    await page.route("**/api/topics/streaming", (route) => route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        sessions: [
          { topicId: atWork.id, sessionKey: keys.atWork, state: "streaming" },
          { topicId: onWait.id, sessionKey: keys.onWait, state: "streaming" },
        ],
      }),
    }));

    const ws = await interceptWebSocket(page, /\/ws(?:\?|$)/);
    // Open as tabs: a chat with no tab and no message is not in the window's topic list at all.
    await resetPaneStore(page.request, [atWork.id, onWait.id]);
    await page.setViewportSize({ width: 1440, height: 900 });
    await goToApp(page);
    await page.keyboard.press("Escape");

    await stageAttention(ws, attentionUpdated(`topic:${atWork.id}`, { state: "working" }));
    await stageAttention(ws, attentionUpdated(`topic:${onWait.id}`, { state: "working" }));
    // The action of each turn, as the server's global frame says it (`applyActionFrame`).
    ws.send({ type: "stream:action", topicId: atWork.id, sessionKey: keys.atWork, action: "read" });
    // `wait_for_agent` is a `tool` action: the server names the tool because it waits on work (the `wait` action is the person's turn).
    ws.send({ type: "stream:action", topicId: onWait.id, sessionKey: keys.onWait, action: "tool", tool: "mcp__topics__wait_for_agent" });

    await page.evaluate(() => window.dispatchEvent(new CustomEvent("topics:open-utility", { detail: { type: "agents" } })));
    const pane = page.getByTestId("agents-pane");
    await expect(pane).toBeVisible({ timeout: 15_000 });
    await pane.getByTestId("agents-place-agent").first().click();
    const sessionOf = (name: string) => pane.getByTestId("agents-session").filter({ hasText: name });
    await expect(sessionOf(`E2E-AgenteLavora-${STAMP}`).locator('[data-loader-state="working"]')).toBeVisible({ timeout: 15_000 });
    await expect(sessionOf(`E2E-AgenteAspetta-${STAMP}`).locator('[data-loader-state="pending"]')).toBeVisible({ timeout: 15_000 });
    // The session on its wait tool is never drawn as one that writes, and says what it waits on.
    await expect(sessionOf(`E2E-AgenteAspetta-${STAMP}`).locator('[data-loader-state="working"]')).toHaveCount(0);
    await expect(sessionOf(`E2E-AgenteAspetta-${STAMP}`).getByTestId("agents-session-state")).toHaveText("Aspetta un sottoagente");
    await expect(sessionOf(`E2E-AgenteLavora-${STAMP}`).getByTestId("agents-session-state")).toHaveText("sta lavorando");
    // The counts apart: one at work, one waiting on its work, on the agent's page and on the sidebar tile.
    const counts = pane.getByTestId("agents-group-counts");
    await expect(counts).toContainText("1 al lavoro");
    await expect(counts.getByTestId("agents-group-pending")).toHaveText("1 in attesa");
    await expect(page.getByTestId("sidebar-agents-tail")).toHaveText("1 al lavoro · 1 in attesa");

    for (const [width, height] of WIDTHS) {
      await page.setViewportSize({ width, height });
      await expect(pane.locator("[data-loader-state]:visible").first()).toBeVisible({ timeout: 15_000 });
      await shoot(page, width, height, `loader-states-agents-${width}.jpg`);
    }
  } finally {
    for (const id of ids) await deleteTopic(page.request, id).catch(() => {});
    removeTmpDir(root);
  }
});

test("loader states in a project window: the process log at work beside a chat that waits on its sub-agent", async ({ page }) => {
  test.setTimeout(120_000);
  const created = `${canonicalTmpRoot()}/e2e-loader-process-${STAMP}`;
  mkdirSync(created, { recursive: true });
  writeFileSync(`${created}/package.json`, JSON.stringify({ name: "e2e-loader-process" }));
  const project = realpathSync(created);
  const ids: string[] = [];
  try {
    const chat = await createTopic(page.request, `E2E-ProgettoAspetta-${STAMP}`, { projectPath: project });
    ids.push(chat.id);

    // A command at work in the project, as the process registry reports it: mocked at
    // the boundary, because `run_command` needs a POSIX shell and Windows has none.
    const processId = `e2e-process-${STAMP}`;
    const startedAt = new Date().toISOString();
    const proc = {
      processId, scriptName: "build release", command: "bun run build", projectPath: project, status: "running",
      pid: 4242, startedAt, ports: [], source: "command", topicId: chat.id,
    };
    await page.route((url) => url.pathname === "/api/scripts", (route) => route.fulfill({
      status: 200, contentType: "application/json", body: JSON.stringify({ scripts: [proc] }),
    }));
    // Read from an offset past the two lines, nothing new: the log does not repeat them.
    await page.route((url) => url.pathname === `/api/scripts/${processId}/output`, (route) => {
      const from = Number(new URL(route.request().url()).searchParams.get("offset") ?? 0);
      const output = from > 0 ? "" : "avvio\ncompilo il client\n";
      return route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ output, offset: 2, done: false, status: "running", startedAt }),
      });
    });

    const ws = await interceptWebSocket(page, /\/ws(?:\?|$)/);
    await resetPaneStore(page.request, []);
    await seedProjectPane(page.request, project);
    await seedProjectInnerChats(page.request, project, [chat.id]);
    await waitForPaneStoreQuiet(page.request);
    await page.setViewportSize({ width: 1440, height: 900 });
    await goToApp(page);

    // The only project open (the pane store was reset): no path in the selector, a Windows path is all CSS escapes.
    const win = page.getByTestId("project-window");
    await expect(win).toHaveCount(1, { timeout: 15_000 });
    const processes = win.locator('[data-testid="project-sidebar-processes"]');
    await expect(processes).toBeVisible({ timeout: 10_000 });
    if ((await processes.getAttribute("aria-expanded")) !== "true") await processes.click();

    // The chat's turn is closed and it waits on a sub-agent: pending.
    await stageAttention(ws, attentionUpdated(`topic:${chat.id}`, {
      state: "working",
      background: [{ id: "sub-1", kind: "subagent", label: "Verifica render", startedAt }],
    }));

    const row = win.locator(`[data-testid="command-process-row"][data-process-id="${processId}"]`);
    await expect(row).toBeVisible({ timeout: 15_000 });
    await row.click();
    await expect(page.getByTestId("process-log-output").last()).toContainText("compilo il client", { timeout: 10_000 });
    // The log's liveness mark is the working loader, next to its Stop.
    const head = win.getByTestId("cell-page-commands");
    await expect(head.getByRole("button", { name: "Ferma" })).toBeVisible();
    await expect(head.locator('[data-loader-state="working"]')).toBeVisible({ timeout: 10_000 });
    await expect(page.locator('[data-loader-state="pending"]:visible').first()).toBeVisible({ timeout: 15_000 });

    for (const [width, height] of WIDTHS) {
      await page.setViewportSize({ width, height });
      // On a phone the bar has room for the name alone: the log's state is in the sheet of its commands.
      if (width < 768) await page.getByTestId("process-log-commands-open").click();
      await expect(page.locator("[data-loader-state]:visible").first()).toBeVisible({ timeout: 15_000 });
      await shoot(page, width, height, `loader-states-process-${width}.jpg`);
    }
  } finally {
    for (const id of ids) await deleteTopic(page.request, id).catch(() => {});
    removeTmpDir(created);
  }
});
