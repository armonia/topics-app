/**
 * THE ONE LINE OF A CHAT IN LINE UNDER THE MACHINE'S TURN CEILING.
 *
 * The frames are staged on the socket (`turn:queued`, as the server broadcasts
 * them): filling the machine for real would make the case depend on the load of
 * whoever runs it. The ceiling itself is proven in `turn-ceiling.test.ts`.
 */
import { expect, test, type Page } from "@playwright/test";
import { createTopic, deleteTopic, resetPaneStore } from "./helpers/api-fixtures";
import { E2E_BASE } from "./helpers/test-server";
import { openChat } from "./helpers/turn-end-sampler";
import { hermetic } from "./fixtures/hermetic";
import IT from "../../client/src/lib/i18n-it";

hermetic(test);
test.use({ viewport: { width: 1280, height: 800 } });

// Uploaded by the CI as `visual-proof-shots-<shard>`.
const SHOTS = "test-results/visual-proof";
const PROOF_WIDTHS = [375, 768, 1440, 3440] as const;

/** Pass the page's socket through and return a way to push server frames on it. */
async function routeFrames(page: Page): Promise<(frame: Record<string, unknown>) => void> {
  let inject: ((data: string) => void) | null = null;
  await page.routeWebSocket(/\/ws/, (ws) => {
    const server = ws.connectToServer();
    ws.onMessage((m) => server.send(m));
    server.onMessage((m) => ws.send(m));
    inject = (data) => ws.send(data);
  });
  return (frame) => {
    if (!inject) throw new Error("the WS route has not caught the socket");
    inject(JSON.stringify(frame));
  };
}

test("a chat in line says so above the composer, until its turn starts", async ({ page, request }) => {
  test.info().annotations.push({ type: "spec", description: "TURN-CEILING-01" });
  const topic = await createTopic(request, `Queued Chat ${Date.now()}`, { provider: "claude-code" }) as unknown as { id: string; name: string; sessionKey: string };
  for (const [role, content] of [["user", "Run the whole suite."], ["assistant", "Started."]]) {
    await request.post(`${E2E_BASE}/api/test/topics/${topic.id}/session-row`, { data: { role, content } });
  }
  await resetPaneStore(request, [topic.id]);

  try {
    const push = await routeFrames(page);
    await openChat(page, topic.name);
    const strip = page.getByTestId("turn-queued-strip");
    await expect(strip).toHaveCount(0);

    push({ type: "turn:queued", sessionKey: topic.sessionKey, queued: true, machine: "Mac" });
    await expect(strip).toHaveText(IT["chat.turnQueued"].replace("{machine}", "Mac"));
    for (const width of PROOF_WIDTHS) {
      await page.setViewportSize({ width, height: 900 });
      // The resize redraws the list: photograph it settled, not its skeleton.
      await expect(page.getByTestId("chat-skeleton")).toHaveCount(0);
      await expect(page.getByTestId("message-content-assistant").getByText("Started.")).toBeInViewport();
      await expect(strip).toBeInViewport({ ratio: 1 });
      await page.screenshot({ path: `${SHOTS}/turn-queued-${width}.png` });
    }

    push({ type: "turn:queued", sessionKey: topic.sessionKey, queued: false, machine: "Mac" });
    await expect(strip).toHaveCount(0);
  } finally {
    await deleteTopic(request, topic.id);
  }
});
