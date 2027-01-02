/**
 * AFTER A RESTART EVERY PIECE IS ON SCREEN ONCE, WHENEVER THE HISTORY LANDS.
 *
 * A window that reconnects to a restarted server gets its open turn twice: the
 * server empties the bubble and tells the turn again from its first piece, and
 * the history the window asked for brings the row as it was written. Which one
 * comes first is a race, and a quiet machine nearly always runs it the same
 * way: twenty restarts passed while the answer could come out written twice.
 *
 * So the order is not left to luck. The frames of the real server and the real
 * answers of `/api/history` go through the test, which only decides when they
 * arrive:
 * - ahead: the history lands after the bubble was emptied, or rewritten whole by
 *   a catch-up, and before the next piece;
 * - late: it lands when fifteen more pieces were already told.
 *
 * Two windows, a long answer in one and an open question in the other: the
 * same race drew the question twice. Each window holds its own frames, or the
 * ones of a chat open in both would reach one of them twice.
 *
 * @covers CCLI-04
 */
import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hermetic } from "./fixtures/hermetic";
import { goToApp, openTopic } from "./helpers";
import { createTopic, deleteTopic, patchTopic, resetPaneStore } from "./helpers/api-fixtures";
import { E2E_BASE, E2E_HOME } from "./helpers/test-server";
import { restartTestServer } from "./helpers/restart-test-server";
import { installFakeAnthropic, startFakeAnthropic, type FakeAnthropic, type FakeRound } from "./helpers/fake-anthropic-api";
import { VIDEO_ON } from "./video-evidence";

hermetic(test);
test.use({ video: VIDEO_ON });
test.describe.configure({ timeout: 180_000 });

type Order = "ahead" | "late";

/** Eighteen seconds of answer: a slow restart must not find it already over, with no order left to choose. */
const PIECES = 60;
const LATE_AFTER = 15;
const SCRIPTS: Record<string, FakeRound[]> = {
  stream: [{ textPieces: PIECES, pieceMs: 300 }],
  ask: [{
    tools: [{
      name: "ask_user_question",
      input: { questions: [{ class: "decision", question: "Quale strada prendo?", header: "Strada", options: [{ label: "Uno" }, { label: "Due" }], multiSelect: false }] },
    }],
  }],
};

const piecesIn = (text: string): number[] => [...text.matchAll(/«(\d+)»/g)].map((m) => Number(m[1]));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * The frame that rewrites the bubble of a turn in flight. Which one comes depends on who is
 * first after the restart: a window already back when the server takes the turn up again is
 * told `stream:start` and every piece anew; one that comes back later gets the whole turn so
 * far in one `stream:catchup`. The history can land across either.
 */
const tellsAgain = (frame: string): boolean =>
  /"type":"stream:catchup"/.test(frame) || (/"type":"stream:start"/.test(frame) && /"reattached":true/.test(frame));

/** From `arm()` on, this window gets the history of a turn in flight at the moment `order` says. */
async function chooseOrder(page: Page, order: Order): Promise<{ arm: () => void; landed: string[] }> {
  let armed = false;
  const landed: string[] = [];
  const emptied = new Set<string>();
  const toldAgain = new Map<string, number>();
  const held = new Map<string, () => void>();

  await page.routeWebSocket(/\/ws(?:\?|$)/, (ws) => {
    const queues = new Map<string, string[]>();
    ws.connectToServer().onMessage((message) => {
      const frame = String(message);
      const key = armed && /"type":"stream:/.test(frame) ? /"sessionKey":"([^"]+)"/.exec(frame)?.[1] : undefined;
      const queue = key ? queues.get(key) : undefined;
      if (queue) { queue.push(frame); return; }
      ws.send(message);
      if (!key) return;
      if (/"type":"stream:content_chunk"/.test(frame)) toldAgain.set(key, (toldAgain.get(key) ?? 0) + 1);
      if (!tellsAgain(frame) || emptied.has(key)) return;
      emptied.add(key);
      if (order !== "ahead") return;
      queues.set(key, []);
      const release = () => {
        const frames = queues.get(key) ?? [];
        queues.delete(key);
        held.delete(key);
        for (const f of frames) ws.send(f);
      };
      held.set(key, release);
      // A window that asks for no history of this chat is not left without its turn.
      setTimeout(() => held.get(key)?.(), 8_000);
    });
  });

  await page.route(/\/api\/history\//, async (route) => {
    if (!armed) return route.continue();
    const key = decodeURIComponent(new URL(route.request().url()).pathname.split("/api/history/")[1] ?? "");
    const answer = await route.fetch().catch(() => null);
    if (!answer) return route.abort();
    const body = await answer.text().catch(() => "");
    if (!body) return route.abort().catch(() => {});
    if (!body.includes('"partial":true')) return route.fulfill({ response: answer, body });
    const due = () => (order === "ahead" ? emptied.has(key) : (toldAgain.get(key) ?? 0) >= LATE_AFTER);
    for (const until = Date.now() + 20_000; Date.now() < until && !due();) await sleep(20);
    if (due()) landed.push(key);
    await route.fulfill({ response: answer, body }).catch(() => {});
    // The page reads and merges the answer before the next frame reaches it.
    await sleep(250);
    held.get(key)?.();
  });
  return { arm: () => { armed = true; }, landed };
}

async function nativeRuntime(body: { on: boolean; workspace?: string }): Promise<unknown> {
  const res = await fetch(`${E2E_BASE}/api/test/native-runtime`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return res.json();
}

async function nativeChat(request: APIRequestContext, name: string): Promise<{ id: string; name: string; sessionKey: string }> {
  const topic = await createTopic(request, name);
  await patchTopic(request, topic.id, { provider: "topics" });
  const sessionKey = (await (await request.get(`${E2E_BASE}/api/topics/${topic.id}`)).json()).topic.sessionKey as string;
  return { id: topic.id, name, sessionKey };
}

const panel = (page: Page, topicId: string) => page.locator(`[data-testid="chat-panel"][data-chat-topic-id="${topicId}"]`);

async function openAndSend(page: Page, chat: { id: string; name: string }, text: string): Promise<void> {
  await goToApp(page);
  await openTopic(page, new RegExp(chat.name));
  await expect(panel(page, chat.id)).toBeVisible({ timeout: 20_000 });
  const input = panel(page, chat.id).getByRole("textbox", { name: /Campo del messaggio|Message input for/ });
  await input.fill(text);
  await input.press("Control+Enter");
}

for (const order of ["ahead", "late"] as const) {
  test(`history ${order} of the turn told again after a restart: every piece and the question once @nightly`, async ({ page, context, request }) => {
    test.info().annotations.push({ type: "spec", description: "CCLI-04" });
    let fake: FakeAnthropic | null = null;
    let undoFake: (() => void) | null = null;
    let workspace = "";
    const topics: string[] = [];
    try {
      fake = await startFakeAnthropic(SCRIPTS);
      undoFake = installFakeAnthropic(E2E_HOME, fake.baseUrl);
      workspace = mkdtempSync(join(tmpdir(), "restart-order-"));
      expect(await nativeRuntime({ on: true, workspace })).toEqual({ ok: true, connected: true });
      const streamChat = await nativeChat(request, `order-stream-${Date.now()}`);
      const askChat = await nativeChat(request, `order-ask-${Date.now()}`);
      topics.push(streamChat.id, askChat.id);
      await resetPaneStore(request, topics);

      const askPage = await context.newPage();
      const askOrder = await chooseOrder(askPage, order);
      await openAndSend(askPage, askChat, "SCEN:ask scegli tu");
      const question = panel(askPage, askChat.id).locator('[data-testid^="tool-call-row-"][data-status="waiting_for_input"]');
      await expect(question).toHaveCount(1, { timeout: 30_000 });

      const streamOrder = await chooseOrder(page, order);
      await openAndSend(page, streamChat, "SCEN:stream scrivi a lungo");
      const bubble = panel(page, streamChat.id).locator('[data-testid="chat-message"][data-role="assistant"]').last();
      const shown = async () => piecesIn((await bubble.textContent().catch(() => "")) ?? "");
      await expect.poll(async () => (await shown()).length, { timeout: 30_000, intervals: [100], message: "8 pieces of the answer are on screen" }).toBeGreaterThanOrEqual(8);

      streamOrder.arm();
      askOrder.arm();
      await restartTestServer();

      await expect.poll(async () => (await shown()).includes(PIECES), { timeout: 60_000, message: "the answer reaches its last piece" }).toBe(true);
      await expect(bubble.locator('[data-testid="stream-token-rate"]')).toHaveAttribute("data-streaming", "false", { timeout: 20_000 });
      expect(streamOrder.landed, "the history of the answer landed when this test wanted it to").toContain(streamChat.sessionKey);
      expect(await shown(), "every piece once, in order").toEqual(Array.from({ length: PIECES }, (_, i) => i + 1));
      await expect(panel(page, streamChat.id).locator('[data-testid="chat-message"][data-role="assistant"]')).toHaveCount(1);
      await expect(question, "the open question is drawn once").toHaveCount(1);
    } finally {
      for (const p of context.pages()) await p.unrouteAll({ behavior: "ignoreErrors" }).catch(() => {});
      for (const id of topics) await deleteTopic(request, id).catch(() => {});
      await nativeRuntime({ on: false }).catch(() => {});
      undoFake?.();
      await fake?.close();
      if (workspace) rmSync(workspace, { recursive: true, force: true });
    }
  });
}
