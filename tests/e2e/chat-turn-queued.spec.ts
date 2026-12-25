/**
 * The one line of a chat that waits its place on the machine
 * (`server/services/turn-ceiling.ts`): it appears on `turn:queued`, and goes
 * away with `queued: false`. The frames are put on the real socket, so what is
 * under test is the client from the wire to the composer, with a photo at each
 * width the design-system gate asks for.
 *
 * @covers TURN-CEILING-01
 */
import { expect } from "@playwright/test";
import { test } from "./fixtures/chat.fixture";
import { goToApp, openTopic } from "./helpers";
import { createTopic, deleteTopic, resetPaneStore } from "./helpers/api-fixtures";
import { seedMessage } from "./helpers/seed-messages";
import { E2E_BASE } from "./helpers/test-server";
import { hermetic } from "./fixtures/hermetic";

hermetic(test);

test.describe("A chat in line under the machine's turn ceiling", () => {
  let topicId = "";
  let topicName = "";
  let sessionKey = "";

  test.beforeEach(async ({ request }) => {
    topicName = `turn-queued-${Date.now()}`;
    const topic = await createTopic(request, topicName);
    topicId = topic.id;
    const res = await request.get(`${E2E_BASE}/api/topics`, { ignoreHTTPSErrors: true });
    const { topics } = (await res.json()) as { topics: Record<string, { id: string; sessionKey: string }> };
    sessionKey = Object.values(topics).find((t) => t.id === topicId)?.sessionKey ?? "";
    expect(sessionKey).toBeTruthy();
    await seedMessage(request, { sessionKey, role: "user", content: "Start the tests again after the restart." });
    await seedMessage(request, { sessionKey, role: "assistant", content: "I will pick it up from where it stopped." });
    await resetPaneStore(request, [topicId]);
  });

  test.afterEach(async ({ request }) => {
    if (topicId) await deleteTopic(request, topicId);
  });

  test("says so in one line, and the line goes away when the turn leaves the queue", async ({ page, chatPage }) => {
    let inject: ((data: string) => void) | null = null;
    await page.routeWebSocket(/\/ws/, (ws) => {
      const server = ws.connectToServer();
      ws.onMessage((m) => server.send(m));
      server.onMessage((m) => ws.send(m));
      inject = (data: string) => ws.send(data);
    });
    const say = (queued: boolean) => inject!(JSON.stringify({ type: "turn:queued", sessionKey, queued, machine: "Mac" }));

    await page.setViewportSize({ width: 1440, height: 900 });
    await goToApp(page);
    await page.keyboard.press("Escape");
    await openTopic(page, new RegExp(topicName));
    await chatPage.messageInput.waitFor({ state: "visible", timeout: 15_000 });

    const strip = page.getByTestId("turn-queued-strip");
    await expect(strip).toHaveCount(0);

    say(true);
    await expect(strip).toBeVisible();
    await expect(strip).toContainText(/Mac/);

    for (const [width, height] of [[1440, 900], [375, 812], [768, 1024], [3440, 1440]] as const) {
      await page.setViewportSize({ width, height });
      await expect(strip).toBeInViewport({ ratio: 1 });
      await expect(chatPage.messageInput).toBeVisible();
      // Crossing a layout breakpoint redraws the history behind a skeleton.
      await expect(page.getByTestId("chat-skeleton")).toHaveCount(0);
      await expect(page.getByText("Start the tests again after the restart.")).toBeVisible();
      await page.screenshot({ path: `test-results/visual-proof/turn-queued-${width}.jpg`, type: "jpeg", quality: 80 });
    }

    await page.setViewportSize({ width: 1440, height: 900 });
    say(false);
    await expect(strip).toHaveCount(0);
  });
});
