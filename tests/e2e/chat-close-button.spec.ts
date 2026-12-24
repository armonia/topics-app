/**
 * chat-close-button.spec.ts - "Archive the chat" under a final answer that says
 * the chat can be closed (card 36b16d40).
 *
 * Three cases pin the signal: a final answer that says it can be closed shows
 * the button, and the click archives the chat with an Undo toast that restores
 * it; "non chiuderla: ..." shows nothing; and an answer that says it can be // allow-italian: quoted agent phrase
 * closed but ends by asking the person something shows nothing either.
 *
 * @covers CHAT-CLOSE-01
 */
import { expect, type APIRequestContext, type Page } from "@playwright/test";
import { test } from "./fixtures/chat.fixture";
import { goToApp, openTopic } from "./helpers";
import { createTopic, deleteTopic, fetchTopic, resetPaneStore } from "./helpers/api-fixtures";
import { seedMessage } from "./helpers/seed-messages";
import { hermetic } from "./fixtures/hermetic";
import { E2E_BASE } from "./helpers/test-server";
import { videoIfAllowed } from "./helpers/recording";

hermetic(test);
test.use({ video: videoIfAllowed("on") });

async function topicState(request: APIRequestContext, topicId: string): Promise<{ sessionKey: string; archived?: boolean }> {
  const res = await request.get(`${E2E_BASE}/api/topics`, { ignoreHTTPSErrors: true });
  expect(res.ok()).toBe(true);
  const { topics } = (await res.json()) as { topics: Record<string, { sessionKey: string; archived?: boolean }> };
  return topics[topicId];
}

test.describe("Archivia la chat dal messaggio finale", () => {
  const topics: string[] = [];
  test.afterAll(async ({ request }) => {
    for (const id of topics) await deleteTopic(request, id).catch(() => {});
  });

  async function seeded(page: Page, request: APIRequestContext, final: string) {
    const name = `close-${Date.now()}-${Math.floor(Math.random() * 1000)}`;
    const topic = await createTopic(request, name);
    topics.push(topic.id);
    await seedMessage(request, { sessionKey: (await topicState(request, topic.id)).sessionKey, role: "assistant", content: final });
    await resetPaneStore(page.request, [topic.id]);
    await goToApp(page);
    await page.keyboard.press("Escape");
    await openTopic(page, new RegExp(name));
    await expect(page.getByText(final.split("\n")[0]).first()).toBeVisible({ timeout: 15_000 });
    return topic.id;
  }

  test("«Puoi chiuderla.» mostra il tasto, il click archivia e l'annulla ripristina", async ({ page, request }) => {
    const id = await seeded(page, request, "Fatto. Puoi chiuderla.");
    const button = page.getByTestId("close-chat-button").getByRole("button");
    await expect(button).toBeVisible();
    for (const width of [375, 1440]) {
      await page.setViewportSize({ width, height: 900 });
      await expect(button).toBeVisible();
      await page.screenshot({ path: test.info().outputPath(`close-button-${width}.png`) });
    }
    await button.click();
    await expect(page.getByTestId("toast-action")).toBeVisible();
    await expect.poll(async () => (await fetchTopic(request, id))?.archived).toBe(true);
    await page.getByTestId("toast-action").click();
    await expect.poll(async () => !!(await fetchTopic(request, id))?.archived).toBe(false);
  });

  test("«Non chiuderla: aspetta X» non mostra il tasto", async ({ page, request }) => {
    await seeded(page, request, "Non chiuderla: aspetta la CI.");
    await expect(page.getByTestId("close-chat-button")).toHaveCount(0);
  });

  test("«Puoi chiuderla» con una domanda in fondo non mostra il tasto", async ({ page, request }) => {
    await seeded(page, request, "Puoi chiuderla.\n\nApro la card?");
    await expect(page.getByTestId("close-chat-button")).toHaveCount(0);
  });
});
