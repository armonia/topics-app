/**
 * AN OPEN COMMAND IS NEVER AN EMPTY BOX.
 *
 * The report (28/12): the space of a command stayed empty until it was over.
 * Three waits looked the same: the model still writing the call, the command
 * running without a word, and Topics itself holding it (the line of heavy
 * commands, the freeze under load). Each one says its own words now, and the
 * words of a frozen command go under what it had already printed.
 *
 * The states are driven from the wire, the frames the server sends. That the
 * engine really sends them is `turn-host-contract` and `turn-host-heavy-contract`;
 * that a command grows while it is written, on a double of the API that holds
 * arguments back like the real one, is `chat-native-tool-phases`.
 *
 * @covers CHAT-TOOL-13 @covers CHAT-TOOL-16 @covers CHAT-TOOL-17
 */
import { expect } from "@playwright/test";
import { test } from "./fixtures/chat.fixture";
import { hermetic } from "./fixtures/hermetic";
import { goToApp, openTopic } from "./helpers";
import { createTopic, deleteTopic, resetPaneStore } from "./helpers/api-fixtures";
import { interceptWebSocket } from "./helpers/ws-helpers";

hermetic(test);

for (const width of [375, 768, 1440, 3440]) {
  test(`a command says what is happening at every step, at ${width}`, async ({ page, request, chatPage }, info) => {
    await page.setViewportSize({ width, height: width === 375 ? 812 : 900 });
    const name = `never-empty-${width}-${Date.now()}`;
    const topicId = (await createTopic(request, name)).id;
    await resetPaneStore(request, [topicId]);
    try {
      const sessionKey = (await (await request.get(`/api/topics/${topicId}`)).json()).topic.sessionKey as string;
      const ws = await interceptWebSocket(page);
      await goToApp(page);
      await page.keyboard.press("Escape");
      const history = page.waitForResponse((r) => r.url().includes("/history/"), { timeout: 20_000 }).catch(() => null);
      await openTopic(page, new RegExp(name));
      await chatPage.messageInput.waitFor({ state: "visible", timeout: 15_000 });
      await history;
      await expect.poll(() => ws.getByType("subscribe").some(({ direction, data }) =>
        direction === "client" && JSON.parse(data).topicIds?.includes(topicId))).toBe(true);

      const id = "toolu_never_empty";
      const command = "bun run build && bun test server/providers";
      const call = (over: Record<string, unknown>) => ws.send({
        type: "stream:tool_call", sessionKey, topicId,
        toolCall: { id, name: "bash", args: { command }, status: "running", detail: { type: "shell", command }, ...over },
      });
      const tail = (partialResult: string) => ws.send({ type: "stream:tool_update", sessionKey, topicId, toolCallId: id, partialResult });
      const row = page.getByTestId(`tool-call-row-${id}`);
      const status = row.getByTestId("shell-silent-status");
      const shot = (step: string) => page.screenshot({ path: info.outputPath(`${step}-${width}.png`), animations: "disabled" });

      ws.send({ type: "stream:start", sessionKey, topicId, messageId: `never-empty-${width}` });

      // Announced, and not a character of the command yet.
      call({ args: {}, status: "pending", detail: { type: "shell", command: "" } });
      await expect(row).toHaveAttribute("data-status", "pending", { timeout: 10_000 });
      await row.getByRole("button").first().click();
      // Off the command: its explanation opens under the pointer and covers the words.
      await page.mouse.move(5, 5);
      await expect(row.getByTestId("tool-call-args")).toHaveText("$ sta scrivendo il comando…");
      await shot("writing");

      // Running, silent.
      call({ startedAt: Date.now() - 40_000 });
      // For how long is on the row, at its right, and only there.
      await expect(status).toHaveText("Non ha ancora scritto niente");
      await expect(row.getByTestId("tool-elapsed")).toHaveText(/^4\d s$/);
      await shot("silent");

      // In the line of heavy commands.
      tail(`[topics: queued since ${Date.now() - 20_000}]`);
      await expect(status).toHaveText(/^In fila da 2\d s: il Mac è carico, parte da solo$/);
      await shot("line");
      tail("");
      await expect(status).toHaveAttribute("data-phase", "silent");

      // It prints: the tail, eight lines at most, and no words under it.
      const lines = (n: number) => Array.from({ length: n }, (_, i) => `✓ test ${i + 1}`).join("\n");
      tail(lines(20));
      await expect(row.getByTestId("shell-running-tail-line")).toHaveCount(8);
      await expect(status).toHaveCount(0);
      const height = async () => (await row.getByTestId("shell-running-tail").boundingBox())!.height;
      const before = await height();
      await shot("output");

      // Frozen: what it had printed stays, the box keeps its height, the words go under it.
      tail(`${lines(20)}\n[topics: frozen since ${Date.now() - 20_000}]`);
      await expect(status).toHaveText(/^Fermo da 2\d s: il Mac è carico, riprende da solo$/);
      await expect(row.getByTestId("shell-running-tail-line").last()).toHaveText("✓ test 20");
      expect(await height()).toBe(before);
      await expect(row).not.toContainText("[topics:");
      await shot("frozen");

      tail(lines(24));
      await expect(status).toHaveCount(0);
      await expect(row.getByTestId("shell-running-tail-line").last()).toHaveText("✓ test 24");
    } finally {
      await deleteTopic(request, topicId).catch(() => {});
    }
  });
}
