/**
 * A CHAT THAT OPENS DOES NOT WRAP ITS LAST WORDS TWICE (TOPIC-FIRST-01).
 *
 * While the rows are on their way the last message stands at the foot, from the
 * preview the client already holds. It was narrower than the row that takes its
 * place (318 against 374px on a phone, 718 against 752 at 1440), so the same
 * words went to a new line and back in front of the reader.
 *
 * @covers TOPIC-FIRST-01
 */
import { expect, test } from "@playwright/test";
import { hermetic } from "./fixtures/hermetic";
import { createTopic, deleteTopic, resetPaneStore } from "./helpers/api-fixtures";
import { seedMessage } from "./helpers/seed-messages";

hermetic(test);
const NAME = `Listino di gennaio ${Date.now()}`;
const LAST = "Due schede su tre sono pronte: finisco stanotte e domani alle nove trovi qui il link, con le foto prima e dopo.";
let topicId = "";
let sessionKey = "";

test.beforeAll(async ({ request }) => {
  topicId = (await createTopic(request, NAME)).id;
  sessionKey = `topic:${topicId.slice(0, 8)}`;
  const first = await seedMessage(request, { sessionKey, role: "user", content: "Quanto manca alle schede?" });
  await seedMessage(request, { sessionKey, role: "assistant", content: LAST, parentId: first.id });
});
test.afterAll(async ({ request }) => { if (topicId) await deleteTopic(request, topicId); });
test.beforeEach(async ({ request }) => { await resetPaneStore(request, [topicId]); });

for (const [width, height] of [[390, 844], [834, 1112], [1440, 900]] as const) {
  test(`at ${width} the last message is as wide before its row as after`, async ({ page }) => {
    test.info().annotations.push({ type: "spec", description: "TOPIC-FIRST-01" });
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => { release = r; });
    await page.route((url) => url.pathname === `/api/history/${encodeURIComponent(sessionKey)}`, async (route) => {
      await gate;
      await route.continue();
    });
    await page.setViewportSize({ width, height });
    await page.goto(`/?topic=${topicId}`);
    const preview = page.locator("[data-preview-words]");
    await expect(preview).toBeVisible({ timeout: 20_000 });
    const read = (el: Element) => { const r = el.getBoundingClientRect(); return { left: Math.round(r.left), width: Math.round(r.width), size: getComputedStyle(el).fontSize }; };
    const before = await preview.evaluate(read);
    release();
    const words = page.getByTestId("virtuoso-item-list").locator(".message-content").last();
    await expect(words).toContainText("Due schede su tre", { timeout: 20_000 });
    await expect(preview).toHaveCount(0);
    const after = await words.evaluate(read);
    console.log(`opening-width ${width} ${JSON.stringify({ before, after })}`);
    expect(Math.abs(after.width - before.width), "the same words, the same width").toBeLessThanOrEqual(1);
    expect(Math.abs(after.left - before.left)).toBeLessThanOrEqual(1);
    expect(before.size).toBe(after.size);
  });
}
