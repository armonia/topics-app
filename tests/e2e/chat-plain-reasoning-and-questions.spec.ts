/**
 * The reasoning is grey text without a container, only commands fold when the
 * turn ends, and a question in the deck is readable down to its free answer, at the
 * four widths of the board and in the dark theme.
 *
 * @covers THINK-07
 * @covers ASK-14
 */
import { expect, type Page } from "@playwright/test";
import { test } from "./fixtures/chat.fixture";
import { goToApp, openTopic } from "./helpers";
import { createTopic, deleteTopic, resetPaneStore } from "./helpers/api-fixtures";
import { hermetic } from "./fixtures/hermetic";
import { seedMessage } from "./helpers/seed-messages";

hermetic(test);

const THOUGHT = Array.from({ length: 30 }, (_, i) => `Step ${i + 1}: comparing what can be built again with what cannot.`).join("\n");
const LAST_LINE = "Step 30: comparing what can be built again with what cannot.";
const QUESTION = "Should I free the disk space by deleting the old builds, the caches, both, or neither?";
const DETAIL = "Removes what can be built again, and takes a few minutes the next time the project is built.";
const OPTIONS = ["Old builds", "Caches", "Both of them", "Nothing"].map((label) => ({ label, description: DETAIL }));

test.describe("Plain reasoning and readable questions", () => {
  let topicId: string;
  let topicName: string;

  test.beforeAll(async ({ request }) => {
    topicName = "Free some disk space";
    topicId = (await createTopic(request, topicName)).id;
    const full = await (await request.get(`/api/topics/${topicId}`)).json();
    const sessionKey: string = full.sessionKey ?? full.topic?.sessionKey;
    const tool = (id: string) => ({ kind: "tool", toolCall: { id, name: "Bash", args: { command: `du -sh ${id}` }, status: "success", result: "ok" } });
    await seedMessage(request, { sessionKey, role: "user", content: "help me free some space" });
    await seedMessage(request, {
      sessionKey, role: "assistant", content: "The old builds take the most.",
      blocks: [
        { kind: "thinking", text: THOUGHT },
        { kind: "text", text: "I look at the folders first." },
        tool("pr-1"), tool("pr-2"),
        { kind: "text", text: "The old builds take the most." },
      ],
    });
    await seedMessage(request, {
      sessionKey, role: "assistant", content: "",
      toolCalls: [{
        id: "pr-ask", name: "mcp__topics__ask_user_question",
        args: { questions: [{ question: QUESTION, header: "Space", options: OPTIONS }] },
        status: "waiting_for_input", startedAt: Date.now() - 4_000,
        userInputSchema: { kind: "questions", questions: [{ question: QUESTION, header: "Space", options: OPTIONS, multiSelect: false }] },
      }],
    });
  });

  test.afterAll(async ({ request }) => {
    if (topicId) await deleteTopic(request, topicId);
  });

  test.beforeEach(async ({ request }) => {
    await resetPaneStore(request, [topicId]);
  });

  async function check(page: Page, width: number) {
    const row = page.getByTestId("reasoning-row").last();
    await expect(row).toContainText(LAST_LINE, { timeout: 15_000 });
    await expect(row.locator("svg, button")).toHaveCount(0);
    const styles = await row.evaluate((el) => [el, ...el.querySelectorAll("*")].map((n) => {
      const s = getComputedStyle(n);
      return { maxHeight: s.maxHeight, rule: s.borderLeftWidth, clipped: n.scrollHeight - n.clientHeight };
    }));
    for (const s of styles) {
      expect(s.maxHeight).toBe("none");
      expect(s.rule).toBe("0px");
      expect(s.clipped).toBeLessThanOrEqual(1);
    }
    // Only the commands fold: the commentary stays in sight.
    await expect(page.getByText("I look at the folders first.")).toBeVisible();
    await expect(page.getByTestId("turn-work-fold")).toHaveAttribute("data-actions", "2");

    const other = page.getByTestId("questions-deck").getByTestId("ask-other");
    const field = other.getByTestId("ask-other-input-0");
    // The list ends above the free answer, which covers no option and paints no
    // background of its own.
    const list = await page.getByTestId("questions-deck").getByTestId("ask-form-body").boundingBox();
    const box = await other.boundingBox();
    expect(list!.y + list!.height).toBeLessThanOrEqual(box!.y + 0.5);
    expect(await other.evaluate((el) => getComputedStyle(el).backgroundColor)).toBe("rgba(0, 0, 0, 0)");
    // The free answer is one row: its name and the box side by side.
    const name = (await other.getByText("Altro", { exact: true }).boundingBox())!;
    const input = (await field.boundingBox())!;
    expect(name.x + name.width).toBeLessThanOrEqual(input.x);
    expect(name.y + name.height).toBeGreaterThan(input.y);
    await field.scrollIntoViewIfNeeded();
    await expect(field).toBeInViewport({ ratio: 1 });
    await field.fill("only the builds older than a month, and tell me how much that frees");
    await expect(field).toBeInViewport({ ratio: 1 });
    // The end of the list fades while options are hidden below, and only then.
    // The fade is scroll driven: an engine without it draws no fade at all.
    if (await page.evaluate(() => CSS.supports("animation-timeline: scroll()"))) {
      const options = page.getByTestId("questions-deck").getByTestId("ask-form-body");
      const mask = () => options.evaluate((el) => getComputedStyle(el).maskImage);
      await options.evaluate((el) => el.scrollTo(0, 0));
      const hidden = await options.evaluate((el) => el.scrollHeight - el.clientHeight > 1);
      if (width === 375) expect(hidden).toBe(true);
      if (hidden) {
        await expect.poll(mask).toContain("linear-gradient");
        await options.evaluate((el) => el.scrollTo(0, el.scrollHeight));
        await expect.poll(mask).toBe("none");
        await options.evaluate((el) => el.scrollTo(0, 0));
      } else {
        expect(await mask()).toBe("none");
      }
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
  }

  test("every option stays reachable by scrolling at 375x667, with the free answer open", async ({ page, chatPage }) => {
    await page.setViewportSize({ width: 375, height: 667 });
    await goToApp(page);
    await page.keyboard.press("Escape");
    await openTopic(page, new RegExp(topicName));
    await chatPage.messageInput.waitFor({ state: "visible", timeout: 15_000 });
    await check(page, 375);
    const deck = page.getByTestId("questions-deck");
    await expect(deck.getByTestId("ask-other-input-0")).not.toHaveValue("");
    const radios = deck.getByTestId("ask-form-body").getByRole("radio");
    await expect(radios).toHaveCount(OPTIONS.length);
    for (const radio of await radios.all()) {
      await radio.scrollIntoViewIfNeeded();
      await expect(radio).toBeInViewport({ ratio: 1 });
    }
    await page.screenshot({ path: test.info().outputPath("options-more-below-375x667.png") });
  });

  for (const [width, height] of [[375, 812], [768, 1024], [1440, 900], [3440, 1440]] as const) {
    for (const scheme of ["light", "dark"] as const) {
      test(`plain reasoning and reachable free answer at ${width}, ${scheme}`, async ({ page, chatPage }) => {
        await page.emulateMedia({ colorScheme: scheme });
        await page.setViewportSize({ width, height });
        await goToApp(page);
        await page.keyboard.press("Escape");
        await openTopic(page, new RegExp(topicName));
        await chatPage.messageInput.waitFor({ state: "visible", timeout: 15_000 });
        await check(page, width);
        await page.screenshot({ path: test.info().outputPath(`plain-reasoning-${width}-${scheme}.png`) });

        // The same after a reload: the text is whole.
        await page.reload();
        await chatPage.messageInput.waitFor({ state: "visible", timeout: 15_000 });
        await check(page, width);
      });
    }
  }
});
