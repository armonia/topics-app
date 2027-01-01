/**
 * A server or ai-bridge pause must not cost the client a streaming turn or
 * change the panes in its window.
 */
import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { processRows } from "./helpers/platform";
import { goToApp } from "./helpers";
import { createTopic, deleteTopic, resetPaneStore, waitForTopicVisible } from "./helpers/api-fixtures";
import { E2E_BASE, E2E_PORT, testServerEnv, daemonAuthHeaders } from "./helpers/test-server";
import { portHolders } from "./helpers/server-death";
import { hermetic } from "./fixtures/hermetic";
import { installSlowTurnCli } from "./helpers/fake-claude-cli";
import { VIDEO_ON } from "./video-evidence";

hermetic(test);
test.use({ video: VIDEO_ON });
test.describe.configure({ timeout: 300_000 });

const STOP_MS = 60_000;
const SERVER_STOP_MS = 100_000;
const CHUNKS = 90;
const wire: string[] = [];

function startTurn(sessionKey: string, content: string): { said: () => string; done: Promise<void> } {
  let sse = "";
  const done = (async () => {
    const res = await fetch(`${E2E_BASE}/api/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...daemonAuthHeaders() },
      body: JSON.stringify({ sessionKey, messages: [{ role: "user", content }] }),
    });
    if (!res.ok || !res.body) throw new Error(`POST /api/chat answered ${res.status}`);
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    for (;;) {
      const { done: end, value } = await reader.read();
      if (end) break;
      sse += decoder.decode(value);
    }
  })();
  done.catch(() => {});
  return { said: () => sse, done };
}

async function sessionKeyOf(request: APIRequestContext, topicId: string): Promise<string> {
  const response = await request.get(`${E2E_BASE}/api/topics`);
  const body = (await response.json()) as { topics: Record<string, { id: string; sessionKey: string }> };
  const topic = Object.values(body.topics).find((item) => item.id === topicId);
  if (!topic) throw new Error(`topic ${topicId} was missing from /api/topics`);
  return topic.sessionKey;
}

async function visiblePaneIds(page: Page): Promise<string[]> {
  return page.locator("[data-pane-id]").evaluateAll((tabs) =>
    tabs.map((tab) => (tab as HTMLElement).dataset.paneId ?? "").filter(Boolean),
  );
}

async function pauseProcess(pid: number, durationMs = STOP_MS): Promise<void> {
  // Not Date.now(): a wall clock being corrected runs slower than the timer, and a whole pause read a few ms short.
  const startedAt = performance.now();
  process.kill(pid, "SIGSTOP");
  try {
    await new Promise((resolve) => setTimeout(resolve, durationMs));
  } finally {
    process.kill(pid, "SIGCONT");
  }
  if (performance.now() - startedAt < durationMs - 5) throw new Error(`process pause lasted less than ${durationMs}ms`);
}

async function findBridgePid(timeoutMs = 15_000): Promise<number> {
  const socket = testServerEnv(E2E_PORT).TOPICS_AI_BRIDGE_SOCKET;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const matches = processRows().filter((row) => row.command.includes(socket) && row.command.includes("ai-bridge"));
    if (matches.length === 1) return Number(matches[0]!.pid);
    if (matches.length > 1) throw new Error(`found multiple ai-bridge processes for ${socket}: ${matches.map((row) => row.pid).join(", ")}`);
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`ai-bridge process for the test socket was not found: ${socket}`);
}

async function assertTurnSurvived(
  page: Page,
  request: APIRequestContext,
  topicId: string,
  tag: string,
  pause: () => Promise<void>,
): Promise<void> {
  const sessionKey = await sessionKeyOf(request, topicId);
  const turn = startTurn(sessionKey, `SLOW:${CHUNKS}:${tag}`);
  await expect.poll(() => turn.said().includes(`${tag}-06`), { timeout: 30_000, message: "the slow turn has started" }).toBe(true);
  await expect.poll(async () => (await visibleChunks(page, topicId, tag)).length, { timeout: 15_000 }).toBeGreaterThan(0);

  const documentTimeOrigin = await page.evaluate(() => performance.timeOrigin);
  const panesBefore = await visiblePaneIds(page);
  expect(panesBefore).toHaveLength(2);

  const from = wire.length;
  await pause();

  const holes: number[][] = [];
  await expect.poll(async () => {
    const chunks = await visibleChunks(page, topicId, tag);
    if (chunks.some((chunk, index) => chunk !== index + 1)) holes.push(chunks);
    return chunks.length;
  }, {
    timeout: 20_000,
    intervals: [250],
    message: "the complete streamed turn appears after the process wakes",
  }).toBe(CHUNKS).catch(async (error) => {
    const body = await (await request.get(`${E2E_BASE}/api/history/${encodeURIComponent(sessionKey)}`)).text();
    const stored = new Set(body.match(new RegExp(`${tag}-\\d+`, "g")) ?? []).size;
    const streaming = await (await request.get(`${E2E_BASE}/api/topics/streaming`)).text();
    const shown = (await visibleChunks(page, topicId, tag)).length;
    await page.reload();
    await new Promise((r) => setTimeout(r, 6000));
    console.log("WIRE\n" + wire.slice(Math.max(0, from - 3)).slice(0, 140).join("\n"));
    console.log("SLEEP stuck shown", shown, "stored", stored, "after-reload", (await visibleChunks(page, topicId, tag)).length, "sse", (turn.said().match(new RegExp(`${tag}-\\d+`, "g")) ?? []).length, "streaming", streaming.slice(0, 200));
    throw error;
  });
  await turn.done;
  console.log("WIREOK\n" + wire.slice(Math.max(0, from - 3)).slice(0, 40).join("\n"));

  expect(holes, "every rendered sample is a contiguous prefix with no duplicate chunk").toEqual([]);
  expect(await visibleChunks(page, topicId, tag)).toEqual(Array.from({ length: CHUNKS }, (_, index) => index + 1));
  expect(await page.evaluate(() => performance.timeOrigin), "the page stayed loaded through the pause").toBe(documentTimeOrigin);
  expect(await visiblePaneIds(page), "the same panes remain visible after the pause").toEqual(panesBefore);
}

async function visibleChunks(page: Page, topicId: string, tag: string): Promise<number[]> {
  const text = await page.locator(`[data-testid="chat-panel"][data-chat-topic-id="${topicId}"]`).evaluate((pane) => {
    const bubbles = pane.querySelectorAll<HTMLElement>('[data-testid="chat-message"][data-role="assistant"]');
    return bubbles[bubbles.length - 1]?.textContent ?? "";
  });
  return (text.match(new RegExp(`${tag}-(\\d\\d)`, "g")) ?? []).map((chunk) => Number(chunk.slice(-2)));
}

test.describe("D7c sleep and wake recovery", () => {
  let uninstall: () => void = () => {};
  const topicIds: string[] = [];

  test.beforeAll(async ({ request }) => {
    uninstall = installSlowTurnCli();
    for (const name of ["Sleep wake A", "Sleep wake B"]) {
      topicIds.push((await createTopic(request, name, { provider: "claude-code" })).id);
    }
    const sessionKey = await sessionKeyOf(request, topicIds[0]!);
    await startTurn(sessionKey, "warm up").done;
  });

  test.afterAll(async ({ request }) => {
    uninstall();
    await Promise.all(topicIds.map((id) => deleteTopic(request, id).catch(() => {})));
  });

  test.beforeEach(async ({ page, request }) => {
    await resetPaneStore(request, topicIds);
    await goToApp(page);
    for (const id of topicIds) await waitForTopicVisible(page, id, { timeout: 20_000 });
    await page.locator(`[data-pane-id="${topicIds[0]}"]`).click();
    await expect(page.locator(`[data-testid="chat-panel"][data-chat-topic-id="${topicIds[0]}"]`)).toBeVisible();
  });

  test("server stopped for 100 seconds: reconnect catch-up restores the streaming turn @nightly", async ({ page, request }) => {
    test.info().annotations.push({ type: "spec", description: "RUNTIME-20" });
    // Read from the port, not from globalSetup: a spec that restarts the server changes its pid.
    const holders = portHolders(E2E_PORT);
    if (holders.length !== 1) throw new Error(`expected one test server on port ${E2E_PORT}, found ${holders.length}`);
    let connectedFrames = 0;
    wire.length = 0;
    page.on("console", (m) => { if (m.text().includes("useChat")) wire.push("CONSOLE " + m.text().slice(0, 160)); });
    page.on("response", async (r) => { if (r.url().includes("/api/history/")) { const b = await r.text().catch(() => ""); wire.push(`${new Date().toISOString().slice(14, 23)} HISTORY n=${new Set(b.match(/sleepserver-\d\d/g) ?? []).size} streaming=${b.includes('"isStreaming":true')}`); } });
    page.on("websocket", (socket) => {
      if (new URL(socket.url()).pathname.endsWith("/ws")) {
        socket.on("framereceived", ({ payload }) => {
          const raw = typeof payload === "string" ? payload : payload.toString("utf8");
          try {
            if ((JSON.parse(raw) as { type?: string }).type === "connected") connectedFrames += 1;
            const f = JSON.parse(raw) as Record<string, unknown>;
            if (/^(stream:|message:new|connected|turn:)/.test(String(f.type))) {
              const s = raw.match(/sleepserver-\d\d/g) ?? [];
              wire.push(`${new Date().toISOString().slice(14, 23)} ${f.type} ${s[0] ?? ""}..${s[s.length - 1] ?? ""} n=${s.length} ${String(f.messageId ?? "").slice(0, 6)} ${String(f.sessionKey ?? f.topicId ?? "").slice(0, 14)}`);
            }
          } catch { /* Other frame formats do not prove the handshake. */ }
        });
      }
    });
    await assertTurnSurvived(page, request, topicIds[0]!, "sleepserver", async () => {
      const beforePause = connectedFrames;
      await pauseProcess(holders[0]!.pid, SERVER_STOP_MS);
      await expect.poll(() => connectedFrames, {
        timeout: 30_000,
        message: "the app WebSocket completed a new handshake after the server resumed",
      }).toBeGreaterThan(beforePause);
    });
  });

  test("ai-bridge stopped for 60 seconds: the streaming turn and panes survive @nightly", async ({ page, request }) => {
    test.info().annotations.push({ type: "spec", description: "RUNTIME-20" });
    const pid = await findBridgePid();
    await assertTurnSurvived(page, request, topicIds[0]!, "sleepbridge", () => pauseProcess(pid));
  });
});
