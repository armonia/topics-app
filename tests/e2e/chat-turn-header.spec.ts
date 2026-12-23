/**
 * The head of a finished turn names who did it, with which model, how long it
 * took and how it ended, at desktop and phone widths; the path of a read file
 * shows a preview with its two commands on hover. Screens of the turn with a
 * command, the reasoning and the hovered toolbar are attached for the review.
 *
 * @covers CHAT-USAB-01
 * @covers CHAT-USAB-03
 */
import { test, expect } from "@playwright/test";
import { goToApp, openTopic } from "./helpers";
import { createTopic, deleteTopic, resetPaneStore } from "./helpers/api-fixtures";
import { seedMessage } from "./helpers/seed-messages";
import { hermetic } from "./fixtures/hermetic";

hermetic(test);

test.describe("Turn head and path preview", () => {
  let topicId: string;
  let topicName: string;

  test.beforeAll(async ({ request }) => {
    topicName = `turn-head-${Date.now()}`;
    const topic = await createTopic(request, topicName, { provider: "claude-code" });
    topicId = topic.id;
    const sessionKey = `topic:${topic.id.slice(0, 8)}`;
    await seedMessage(request, { sessionKey, role: "user", content: "controlla il modulo" });
    await seedMessage(request, {
      sessionKey,
      role: "assistant",
      content: "Fatto.",
      thinking: "Prima leggo il file, poi lancio i test.",
      model: "claude-sonnet-4-5",
      latencyMs: 83_000,
      blocks: [
        { kind: "tool", toolCall: { id: "th-1", name: "Read", args: { file_path: "/src/modulo.ts" }, status: "success", result: "ok" } },
        { kind: "tool", toolCall: { id: "th-2", name: "Bash", args: { command: "bun test" }, status: "success", detail: { type: "shell", command: "bun test" }, result: "ok" } },
        { kind: "text", text: "Fatto." },
      ],
    });
  });

  test.afterAll(async ({ request }) => {
    if (topicId) await deleteTopic(request, topicId);
  });

  test.beforeEach(async ({ request }) => {
    await resetPaneStore(request, [topicId]);
  });

  for (const width of [1440, 375]) {
    test(`the turn head shows agent, duration and outcome at ${width}`, async ({ page }) => {
      test.info().annotations.push({ type: "spec", description: "CHAT-USAB-01" });
      await page.setViewportSize({ width, height: 900 });
      await goToApp(page);
      await openTopic(page, new RegExp(topicName));
      const fold = page.getByTestId("turn-work-fold").filter({ visible: true }).last();
      await expect(fold).toBeVisible({ timeout: 15_000 });
      await expect(fold.getByTestId("turn-agent")).toBeVisible();
      await expect(fold.getByTestId("task-work-duration")).toBeVisible();
      // The turn duration stands alone: «in strumenti» is the tools arc only.
      await expect(fold.getByTestId("task-work-duration")).not.toContainText(/strument|tools/i);
      await expect(fold.getByTestId("turn-outcome")).toHaveAttribute("data-failed", "false");
      await expect(fold.getByTestId("turn-model")).toBeVisible();
      await expect(fold.getByTestId("task-work-title")).toHaveText(/\d+/);

      await fold.getByTestId("task-work-summary").click();
      await expect(fold).toHaveAttribute("data-open", "true");
      await page.getByTestId("chat-message").last().hover();
      const path = page.getByTestId("file-path-preview").first();
      await path.hover();
      const card = page.getByTestId("file-preview-card");
      await expect(card).toBeVisible();
      // toBeVisible ignores clipping: every box must lie inside the viewport.
      const inside = async (id: string) => {
        const b = (await page.getByTestId(id).boundingBox())!;
        expect(b.x, id).toBeGreaterThanOrEqual(0);
        expect(b.y, id).toBeGreaterThanOrEqual(0);
        expect(b.x + b.width, id).toBeLessThanOrEqual(width);
        expect(b.y + b.height, id).toBeLessThanOrEqual(900);
      };
      for (const id of ["file-preview-card", "file-preview-open", "file-preview-folder"]) await inside(id);
      // The card is not clipped by the turn: the element at the centre of each button is the button.
      for (const id of ["file-preview-open", "file-preview-folder"]) {
        const hit = await page.getByTestId(id).evaluate((el) => {
          const r = el.getBoundingClientRect();
          const top = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
          return !!top && el.contains(top);
        });
        expect(hit, `${id} receives the pointer`).toBe(true);
      }
      const shot = test.info().outputPath(`turn-${width}.png`);
      await page.screenshot({ path: shot });
      await test.info().attach(`turn-${width}`, { path: shot, contentType: "image/png" });
    });
  }
});
