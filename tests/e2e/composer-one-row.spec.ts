/**
 * THE WORDS HAVE A ROW OF THEIR OWN, THE COMMANDS THE ONE UNDER IT (CHAT-FIELD-02).
 *
 * From 768 px up, empty or full. On the phone an empty card with no caret folds to
 * one row. The model shows only when it is not the usual one, and the «+» holds
 * what the message leaves with, each with its value.
 *
 * @covers CHAT-FIELD-02
 */
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { hermetic } from "./fixtures/hermetic";
import { createTopic, deleteTopic, resetPaneStore } from "./helpers/api-fixtures";
import { seedMessage } from "./helpers/seed-messages";

hermetic(test);
const NAME = "Campo su due righe " + Date.now();
let topicId = "";

test.beforeAll(async ({ request }) => {
  topicId = (await createTopic(request, NAME)).id;
  const u = await seedMessage(request, { sessionKey: `topic:${topicId.slice(0, 8)}`, role: "user", content: "Quanto manca?" });
  await seedMessage(request, { sessionKey: `topic:${topicId.slice(0, 8)}`, role: "assistant", content: "Domani alle 9.", parentId: u.id });
});
test.afterAll(async ({ request }) => { if (topicId) await deleteTopic(request, topicId); });
test.beforeEach(async ({ request }) => { await resetPaneStore(request, [topicId]); });

for (const width of [1440, 390]) {
  test(`the words over the commands at ${width}, and what the message leaves with in the «+»`, async ({ page }) => {
    await page.setViewportSize({ width, height: 860 });
    await page.goto(`/?topic=${topicId}`);
    // `?topic=` opens the chat by itself: the expectations below wait for it.
    const field = page.getByTestId("chat-message-input");
    const ring = page.getByTestId("chat-input-context-ring");
    await expect(ring).toBeVisible({ timeout: 20_000 });
    await expect(page.getByTestId("composer-controls")).toHaveCount(0);
    // On the phone the caret puts the words on their own row (CHAT-FIELD-03): this is the card at rest.
    if (width === 390) {
      await field.blur();
      await expect.poll(async () => (await page.getByTestId("composer-row").boundingBox())!.height).toBeLessThan(64);
    }
    const [f, r] = [(await field.boundingBox())!, (await ring.boundingBox())!];
    if (width === 390) {
      expect(Math.abs(f.y + f.height / 2 - (r.y + r.height / 2)), "at rest on the phone the ring is on the row of the words").toBeLessThan(8);
      expect(f.width, "the words keep the room").toBeGreaterThan(150);
    } else {
      const card = (await page.getByTestId("composer-row").boundingBox())!;
      const add = (await page.getByTestId("composer-add-menu").boundingBox())!;
      expect(f.y + f.height, "the commands stand under the words").toBeLessThanOrEqual(Math.min(r.y, add.y) + 1);
      expect(f.width, "the words have the whole width").toBeGreaterThan(card.width - 16);
      expect(add.x, "«+» on the left").toBeLessThan(card.x + 16);
      expect(r.x, "the ring on the right").toBeGreaterThan(card.x + card.width / 2);
    }
    const shoot = async (name: string) => {
      const dir = process.env.WORK_SHOT_DIR;
      if (dir) await page.screenshot({ path: join(dir, `${name}-${width}-${test.info().project.name}.png`) });
    };
    await shoot("campo");
    await page.getByTestId("composer-add-menu").click();
    const model = page.getByTestId("composer-model-row");
    await expect(model.getByTestId("composer-model-said")).toHaveText(/\S/);
    // Four rows with their icon in the column of the rows below, and an effort said in words.
    const starts = await page.getByRole("menu").evaluate((menu) => [...menu.querySelectorAll("button")].map((b) => {
      const text = document.createRange(); text.selectNodeContents(document.createTreeWalker(b, NodeFilter.SHOW_TEXT).nextNode()!); // the label, not the value at the end
      return { icon: Math.round(b.querySelector("svg")!.getBoundingClientRect().x), words: Math.round(text.getBoundingClientRect().x) };
    }));
    expect(new Set(starts.map((x) => x.icon)).size, `one column of icons: ${JSON.stringify(starts)}`).toBe(1);
    expect(Math.max(...starts.map((x) => x.words)) - Math.min(...starts.map((x) => x.words)), `one column of words: ${JSON.stringify(starts)}`).toBeLessThanOrEqual(1);
    await expect(page.getByTestId("composer-effort-said")).not.toHaveText(/low|medium|high|max/i);
    await shoot("piu");
    await model.click();
    await expect(page.getByTestId("session-profile-panel")).toBeVisible();
    await shoot("modello");
  });
}

for (const width of [1440, 390]) {
  test(`the microphone or Send, in one place, at ${width}`, async ({ page }) => {
    test.info().annotations.push({ type: "spec", description: "CHAT-FIELD-02" });
    await page.setViewportSize({ width, height: 860 });
    await page.goto(`/?topic=${topicId}`);
    // `?topic=` opens the chat by itself: the expectations below wait for it.
    const field = page.getByTestId("chat-message-input");
    const row = page.getByTestId("composer-row");
    const voice = row.getByTestId("composer-voice");
    const send = row.locator('[data-composer-action="send"]');
    const shoot = async (name: string) => {
      const dir = process.env.WORK_SHOT_DIR;
      if (dir) await row.screenshot({ path: join(dir, `${name}-${width}-${test.info().project.name}.png`) });
    };
    await expect(voice).toBeVisible({ timeout: 20_000 });
    await expect(row.locator("[data-composer-action]"), "no dead Send beside it").toHaveCount(0);
    const [mic, empty] = [(await voice.boundingBox())!, (await field.boundingBox())!];
    await shoot("vuoto");

    await field.fill("Q");
    await expect(send).toBeVisible();
    await expect(voice).toHaveCount(0);
    const [arrow, typed] = [(await send.boundingBox())!, (await field.boundingBox())!];
    expect(Math.abs(arrow.x - mic.x), "Send stands exactly where the microphone was").toBeLessThan(1);
    expect(Math.abs(arrow.width - mic.width)).toBeLessThan(1);
    expect(Math.abs(typed.width - empty.width), "the words do not move").toBeLessThan(1);
    await shoot("scritto");

    // With words in the field the voice is still one step away: dictation adds to them.
    // Only where the browser has a microphone at all: Playwright's WebKit has none.
    if (await page.evaluate(() => !!navigator.mediaDevices?.getUserMedia && typeof MediaRecorder !== "undefined")) {
      await page.getByTestId("composer-add-menu").click();
      await expect(page.getByTestId("composer-dictation")).toBeVisible();
      await page.keyboard.press("Escape");
    }

    await field.fill("");
    await expect(voice).toBeVisible();
    await expect(send).toHaveCount(0);
  });
}
