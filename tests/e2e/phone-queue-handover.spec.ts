/**
 * A PHONE PUT AWAY DOES NOT KEEP ITS QUEUE TO ITSELF.
 *
 * Attilio, 28/12: two photos written at 22:50 and 23:07 arrived at 23:11, when
 * the phone was opened again. The turn's queue lived only on the device, and
 * iOS suspends a hidden app. Now the hidden app hands the queue to the server
 * (CHAT-QUEUE-12). The witness is the fake CLI, which writes down every message
 * it is handed.
 *
 *   1. A message queued on a touch device, the app hidden and then closed: the
 *      CLI reads it after the turn's result, once; reopened, nothing is queued.
 *   2. The same, and another device presses Stop: nothing is sent, and the
 *      phone shows the message queued again.
 *
 * @covers CHAT-QUEUE-12
 */
import { expect, type APIRequestContext, type Page } from "@playwright/test";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { test } from "./fixtures/chat.fixture";
import { goToApp, openTopic } from "./helpers";
import { createTopic, deleteTopic, resetPaneStore } from "./helpers/api-fixtures";
import { E2E_BASE, E2E_HOME, daemonAuthHeaders } from "./helpers/test-server";
import { hermetic } from "./fixtures/hermetic";
import { installQueueTurnsCli } from "./helpers/fake-claude-cli";
import { VIDEO_ON } from "./video-evidence";

hermetic(test);
// `isMobile` and `hasTouch` make `(pointer: coarse)` match; the width stays, so the panes are the usual ones.
test.use({ video: VIDEO_ON, hasTouch: true, isMobile: true });
test.describe.configure({ timeout: 150_000 });

const LOG = join(E2E_HOME, "fake-cli-phone-handover.jsonl");

interface LogLine { at: number; event: string; text?: string; busy?: boolean; tag?: string }
const readLog = (): LogLine[] => existsSync(LOG)
  ? readFileSync(LOG, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as LogLine)
  : [];
const receivedWith = (tag: string) => readLog().filter((l) => l.event === "received" && !!l.text?.includes(tag));
const turnEvent = (event: "turn-start" | "turn-end", tag: string) => readLog().find((l) => l.event === event && l.tag === tag);

async function sessionKeyOf(request: APIRequestContext, topicId: string): Promise<string> {
  const body = (await (await request.get(`${E2E_BASE}/api/topics`)).json()) as { topics: Record<string, { id: string; sessionKey: string }> };
  return Object.values(body.topics).find((t) => t.id === topicId)!.sessionKey;
}

const post = (path: string, body: unknown) => fetch(`${E2E_BASE}${path}`, {
  method: "POST",
  headers: { "Content-Type": "application/json", ...daemonAuthHeaders() },
  body: JSON.stringify(body),
});

/** A turn started from outside the page. */
function startTurn(sessionKey: string, content: string): Promise<void> {
  const done = (async () => {
    const res = await post("/api/chat", { sessionKey, messages: [{ role: "user", content }] });
    if (!res.ok || !res.body) throw new Error(`POST /api/chat answered ${res.status}`);
    const reader = res.body.getReader();
    while (!(await reader.read()).done) { /* to the end */ }
  })();
  done.catch(() => {});
  return done;
}

const queuedBubbles = (page: Page) => page.getByTestId("queued-bubble");

/** What iOS does to an app put away, as far as the page can tell. Returns the server's answer to the hand over. */
async function hideApp(page: Page): Promise<{ status: number; body: { steerId?: string } }> {
  const answer = page.waitForResponse((r) => r.url().endsWith("/api/chat") && !!r.request().postData()?.includes('"handedOver":true'));
  await page.evaluate(() => {
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "hidden" });
    document.dispatchEvent(new Event("visibilitychange"));
  });
  const res = await answer;
  return { status: res.status(), body: await res.json() };
}

test.describe("a hidden phone's queue goes to the server", () => {
  let uninstall: () => void = () => {};
  const topic = { id: "", name: `phone-handover-${Date.now()}`, sk: "" };

  test.beforeAll(async ({ request }) => {
    rmSync(LOG, { force: true });
    uninstall = installQueueTurnsCli(LOG);
    topic.id = (await createTopic(request, topic.name, { provider: "claude-code" })).id;
    topic.sk = await sessionKeyOf(request, topic.id);
    await startTurn(topic.sk, "warm up");
  });

  test.afterAll(async ({ request }) => {
    uninstall();
    await deleteTopic(request, topic.id).catch(() => {});
  });

  test.beforeEach(async ({ request }) => {
    await resetPaneStore(request, [topic.id]);
  });

  async function openChat(page: Page) {
    await goToApp(page);
    await page.keyboard.press("Escape");
    await openTopic(page, new RegExp(topic.name));
    await page.getByRole("textbox", { name: /Campo del messaggio|Message input for/ }).waitFor({ state: "visible", timeout: 15_000 });
  }

  async function queueDuringTurn(page: Page, tag: string, words: string) {
    const turn = startTurn(topic.sk, `LONGTURN:3:2000:${tag}`);
    const chat = page.locator(`[data-testid="chat-panel"][data-chat-topic-id="${topic.id}"]`);
    await expect(chat.getByText(`${tag} round 1.`, { exact: false }).first()).toBeVisible({ timeout: 30_000 });
    const input = page.getByRole("textbox", { name: /Campo del messaggio|Message input for/ });
    await input.fill(words);
    // A touch keyboard's Enter is a new line: the button sends.
    await page.locator('[data-composer-action="queue"]').click();
    await expect(queuedBubbles(page)).toHaveCount(1, { timeout: 10_000 });
    // Wrapped: returned bare, an async function would wait for the turn to end.
    return { turn };
  }

  test("hidden and then closed: the message reaches the CLI at the turn's end, once", async ({ page, context }) => {
    test.info().annotations.push({ type: "spec", description: "CHAT-QUEUE-12" });
    await openChat(page);
    const TAG = "WRITTEN-BEFORE-THE-POCKET";
    const { turn } = await queueDuringTurn(page, "pocket", TAG);

    const handed = await hideApp(page);
    expect(handed.status).toBe(202);
    expect(receivedWith(TAG)).toEqual([]);
    // Suspended for good: nothing of this page can send it from here on.
    await page.close();
    await turn;

    await expect.poll(() => receivedWith(TAG).length, { timeout: 30_000, message: "the message reaches the CLI with the app closed" }).toBe(1);
    const [got] = receivedWith(TAG);
    expect(got!.busy).toBe(false);
    expect(got!.at).toBeGreaterThanOrEqual(turnEvent("turn-end", "pocket")!.at);

    const back = await context.newPage();
    await openChat(back);
    const chat = back.locator(`[data-testid="chat-panel"][data-chat-topic-id="${topic.id}"]`);
    await expect(chat.getByText("got:", { exact: false }).last()).toContainText(TAG, { timeout: 20_000 });
    await expect(queuedBubbles(back)).toHaveCount(0, { timeout: 10_000 });
    expect(receivedWith(TAG)).toHaveLength(1);
  });

  test("Stop on another device after the hand over: nothing is sent, the phone holds the message", async ({ page }) => {
    test.info().annotations.push({ type: "spec", description: "CHAT-QUEUE-12" });
    await openChat(page);
    const TAG = "STOPPED-FROM-THE-DESK";
    const { turn } = await queueDuringTurn(page, "deskstop", TAG);
    const handed = await hideApp(page);
    expect(handed.status).toBe(202);

    expect((await post("/api/chat/abort", { sessionKey: topic.sk })).status).toBe(200);
    await turn;
    await expect.poll(async () => {
      const res = await fetch(`${E2E_BASE}/api/chat/steer?sessionKey=${encodeURIComponent(topic.sk)}&id=${handed.body.steerId}`, { headers: daemonAuthHeaders() });
      return ((await res.json()) as { state?: string }).state;
    }, { message: "the server gave it back" }).toBe("held");

    // A whole turn later, still not sent.
    await startTurn(topic.sk, "AFTER-THE-DESK-STOP");
    expect(receivedWith(TAG)).toEqual([]);

    await page.evaluate(() => {
      Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "visible" });
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await expect(queuedBubbles(page)).toHaveCount(1);
    await expect(page.getByTestId("queued-waiting")).toBeVisible({ timeout: 10_000 });
    await expect.poll(() => page.evaluate((k) => localStorage.getItem(k) !== null, `msgQueue:hold:${topic.sk}`)).toBe(true);
    expect(receivedWith(TAG)).toEqual([]);
  });
});
