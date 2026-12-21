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
import { createTopic, deleteTopic, resetPaneStore } from "./helpers/api-fixtures";
import { interceptWebSocket } from "./helpers/ws-helpers";
import { attentionUpdated, stageAttention } from "./helpers/attention";
import { E2E_BASE } from "./helpers/test-server";

hermetic(test);
test.use({ video: "on" });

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

test("loader states: working, pending and needs-you side by side, the Board tab with its three numbers, the sub-agents strip", async ({ page }) => {
  test.setTimeout(120_000);
  const ids: string[] = [];
  const cards: Card[] = [];
  try {
    const working = await createTopic(page.request, NAME.working);
    const pending = await createTopic(page.request, NAME.pending);
    const waiting = await createTopic(page.request, NAME.waiting);
    ids.push(working.id, pending.id, waiting.id);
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
    await page.route("**/api/all-boards/tasks", async (route) => {
      const res = await route.fetch();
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
      background: [{ id: "sub-1", kind: "subagent", label: "Verifica render", startedAt: since }],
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
    await expect(rowOf(NAME.pending).locator('[data-loader-state="pending"][data-waiting-on="subagent"]')).toBeVisible({ timeout: 15_000 });
    await expect(rowOf(NAME.waiting).locator('[data-loader-state="waiting"]')).toBeVisible({ timeout: 15_000 });
    await expect(tabOf(NAME.working).locator('[data-loader-state="working"]')).toBeVisible();
    await expect(tabOf(NAME.pending).locator('[data-loader-state="pending"]')).toBeVisible();
    // The chat that waits is never drawn as one that writes.
    await expect(rowOf(NAME.pending).locator('[data-loader-state="working"]')).toHaveCount(0);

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
    const strip = page.locator('[data-testid="subagent-row"]');
    await expect(strip.filter({ hasText: "Verifica render" })).toHaveAttribute("data-loader-state", "working", { timeout: 15_000 });
    const awaitingRow = strip.filter({ hasText: "Build release" });
    await expect(awaitingRow).toHaveAttribute("data-loader-state", "pending");
    await expect(awaitingRow.locator("svg.lucide-clock")).toHaveCount(0);
    await expect(awaitingRow.locator("canvas")).toHaveCount(1);
    await expect(strip.filter({ hasText: "Migrazione" })).toHaveAttribute("data-loader-state", "waiting");

    await boardTab.screenshot({ path: test.info().outputPath("loader-states-board-tab-1440.png") });
    // The frame at the four widths of the visual proof (D20): 1440 first, as it is now.
    for (const [width, height] of [[1440, 900], [3440, 1440], [768, 1024], [375, 812]] as const) {
      await page.setViewportSize({ width, height });
      // The layout redraws: one of the three loaders is on screen again before the frame.
      await expect(page.locator("[data-loader-state]:visible").first()).toBeVisible({ timeout: 15_000 });
      await page.screenshot({ path: test.info().outputPath(`loader-states-${width}.jpg`), type: "jpeg", quality: 80 });
    }

    // The board itself: the deferred card's chip and the card waiting on its checks wear the pending loader.
    await page.setViewportSize({ width: 1440, height: 900 });
    await boardTab.click();
    const board = page.getByTestId("kanban-board").first();
    await expect(board).toBeVisible({ timeout: 15_000 });
    const deferredCard = board.locator("[data-task-card]", { hasText: `E2E-Rinviata-${STAMP}` });
    await expect(deferredCard.locator('[data-testid="dispatch-chip"][data-state="waiting"]')).toHaveAttribute("data-loader-state", "pending", { timeout: 15_000 });
    await expect(board.locator("[data-task-card]", { hasText: `E2E-Controlli-${STAMP}` }).getByTestId("card-checks-running")).toHaveAttribute("data-loader-state", "pending");
    for (const [width, height] of [[1440, 900], [3440, 1440], [768, 1024], [375, 812]] as const) {
      await page.setViewportSize({ width, height });
      await expect(page.locator("[data-loader-state]:visible").first()).toBeVisible({ timeout: 15_000 });
      await page.screenshot({ path: test.info().outputPath(`loader-states-board-${width}.jpg`), type: "jpeg", quality: 80 });
    }
  } finally {
    for (const c of cards) await page.request.delete(`${E2E_BASE}/api/boards/_none/tasks/${c.id}`).catch(() => {});
    for (const id of ids) await deleteTopic(page.request, id).catch(() => {});
  }
});
