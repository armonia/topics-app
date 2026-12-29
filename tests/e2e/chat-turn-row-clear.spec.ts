/**
 * The row of the running turn and the row of what the chat waits on are two
 * rows, one under the other: on 26/12 the first ended 12px inside the second
 * (a 32px loader in the 14px box of a message's meta line).
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect } from "@playwright/test";
import { test } from "./fixtures/chat.fixture";
import { hermetic } from "./fixtures/hermetic";
import { goToApp, openTopic } from "./helpers";
import { createTopic, deleteTopic, patchTopic, resetPaneStore } from "./helpers/api-fixtures";
import { E2E_BASE } from "./helpers/test-server";
import { interceptWebSocket } from "./helpers/ws-helpers";
import { WORK_LINE } from "./helpers/chat-work";

hermetic(test);

test("the running turn's row ends above the row of what the chat waits on", async ({ page, request, chatPage }, info) => {
  info.annotations.push({ type: "spec", description: "CHAT-LIVEBAR-01" });
  const folder = mkdtempSync(join(tmpdir(), "turn-row-clear-"));
  const topic = await createTopic(request, `turn-row-clear-${Date.now()}`);
  try {
    await patchTopic(request, topic.id, { projectPath: folder });
    const sessionKey = (await (await request.get(`${E2E_BASE}/api/topics/${topic.id}`)).json()).topic.sessionKey as string;
    await resetPaneStore(request, [topic.id]);
    const ws = await interceptWebSocket(page);
    await goToApp(page);
    await page.keyboard.press("Escape");
    const history = page.waitForResponse((r) => r.url().includes("/history/"), { timeout: 20_000 }).catch(() => null);
    await openTopic(page, new RegExp(topic.name));
    await chatPage.messageInput.waitFor({ state: "visible", timeout: 15_000 });
    await history;

    ws.send({ type: "stream:start", sessionKey, topicId: topic.id, messageId: "msg_turn_row_clear" });
    ws.send({ type: "stream:delta", sessionKey, topicId: topic.id, content: "Reading the queue." });
    const wait = await request.post(`${E2E_BASE}/api/sessions/${encodeURIComponent(sessionKey)}/pr-waits`, {
      data: { repo: "example/app", number: 41, until: "merged", expires_in_minutes: 60 },
    });
    expect(wait.status(), await wait.text()).toBe(200);

    const row = page.getByTestId("chat-streaming-indicator");
    const waiting = page.locator(WORK_LINE);
    await expect(row).toBeVisible({ timeout: 15_000 });
    await expect(waiting).toContainText("PR #41", { timeout: 20_000 });
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: 844 });
      await expect(row).toBeVisible();
      await expect(waiting).toBeVisible();
      await expect.poll(async () => {
        const [a, b] = [await row.boundingBox(), await waiting.boundingBox()];
        return a && b ? Math.round(a.y + a.height - b.y) : null;
      }, { message: `${width}: pixels of the turn row inside the waiting row` }).toBeLessThanOrEqual(0);
      await page.screenshot({ path: info.outputPath(`turn-row-${width}.png`) });
    }
  } finally {
    await deleteTopic(request, topic.id).catch(() => {});
    rmSync(folder, { recursive: true, force: true });
  }
});
