import { expect, test, type Locator, type Page } from "@playwright/test";
import { hermetic } from "./fixtures/hermetic";
import { createTopic, deleteTask, deleteTopic, resetPaneStore } from "./helpers/api-fixtures";
import { boardIdFor, ensureBoardProject } from "./helpers/board-project";
import { AA_GRAFICA, AA_TESTO, paintedContrast } from "./helpers/contrast";
import { canonicalTmpDir, removeTmpDir } from "./helpers/file-project";
import { seedMessage } from "./helpers/seed-messages";
import { E2E_BASE } from "./helpers/test-server";

hermetic(test);

/**
 * EVERYTHING WRITTEN IN THE PERSON'S BUBBLE READS ON IT.
 *
 * The bubble is a grey of its own, darker than the page in the light theme and
 * lighter in the dark one, so a colour tuned on the page does not hold there: a
 * link was 2.4:1 and the line beside a quote was the bubble's own grey.
 *
 * @covers CONTRAST-01
 */
const DIR = canonicalTmpDir("e2e-bubble-contrast");
const BOARD = boardIdFor(DIR);
const LINK = "https://example.com/listino";

/** The line beside a quote, measured as if it were ink. */
async function lineContrast(quote: Locator): Promise<number> {
  await quote.evaluate((el: HTMLElement) => { el.style.color = getComputedStyle(el).borderLeftColor; });
  const ratio = await paintedContrast(quote);
  await quote.evaluate((el: HTMLElement) => { el.style.color = ""; });
  return ratio;
}

async function reads(what: string, leaf: Locator): Promise<void> {
  await expect.poll(() => paintedContrast(leaf), { message: what }).toBeGreaterThanOrEqual(AA_TESTO);
}

async function paint(page: Page, colorScheme: "light" | "dark", width: number): Promise<void> {
  await page.setViewportSize({ width, height: 844 });
  await page.emulateMedia({ colorScheme });
}

test.describe("the person's bubble", () => {
  let topicId = "";
  let taskId = "";
  let file = "";
  test.beforeAll(async ({ request }) => {
    topicId = (await createTopic(request, `bubble-contrast-${Date.now()}`)).id;
    const sessionKey = `topic:${topicId.slice(0, 8)}`;
    await seedMessage(request, { sessionKey, role: "user", content: "> Two doors or three?\nAsk @Marta and look at [@The list](/tab/task/0123abcd)" });
    await seedMessage(request, { sessionKey, role: "user", content: "Answer to open question 0123abcd «Which colour for the front?»: White" });
    const post = async <T,>(path: string, data: unknown): Promise<T> => {
      const res = await request.post(`${E2E_BASE}${path}`, { data });
      expect(res.ok(), `${path}: ${res.status()}`).toBe(true);
      return (await res.json()) as T;
    };
    const up = await request.post(`${E2E_BASE}/api/upload`, { multipart: { file: { name: "list.txt", mimeType: "text/plain", buffer: Buffer.from("one\n") } } });
    file = ((await up.json()) as { path: string }).path;
    await ensureBoardProject(request, BOARD);
    taskId = (await post<{ id: string }>(`/api/boards/${BOARD}/tasks`, { text: "Kitchen estimate", status: "backlog" })).id;
    await post(`/api/boards/${BOARD}/tasks/${taskId}/comments`, { content: `See [the list](${LINK}) and run \`list --all\`\n\n> The price of May`, quiet: true });
  });
  test.beforeEach(async ({ request }) => { await resetPaneStore(request, [topicId]); });
  test.afterAll(async ({ request }) => {
    await deleteTask(request, BOARD, taskId);
    await deleteTopic(request, topicId);
    removeTmpDir(DIR);
  });

  for (const colorScheme of ["light", "dark"] as const) for (const width of [1440, 390]) {
    test(`${colorScheme} ${width}: a name, a mention, a quote and an answer in a chat`, async ({ page }) => {
      await paint(page, colorScheme, width);
      await page.goto(`/topic/${topicId}`);
      const bubbles = page.locator('[data-role="user"] .user-bubble');
      const name = bubbles.getByText("@Marta", { exact: true });
      await expect(name).toBeVisible({ timeout: 20_000 });
      await reads("@name", name);
      await reads("mention", bubbles.getByTestId("mention-chip").locator("button > span"));
      const quote = bubbles.getByText("Two doors or three?", { exact: true });
      await reads("quote", quote);
      expect(await lineContrast(quote), "line of the quote").toBeGreaterThanOrEqual(AA_GRAFICA);
      await reads("question of an answer", bubbles.getByTestId("question-answer-question"));
    });

    test(`${colorScheme} ${width}: a link, code, a quote and a file in a comment`, async ({ page }) => {
      await paint(page, colorScheme, width);
      // A comment sent by this test is an agent's note, folded and with no bubble: served as one written here, with a file.
      await page.route(`**/api/boards/${BOARD}/tasks/${taskId}`, async (route) => {
        const response = await route.fetch();
        const data = (await response.json()) as { comments: Record<string, unknown>[] };
        await route.fulfill({ response, json: { ...data, comments: data.comments.map((c) => ({ ...c, origin: "interface", author: "user", agentNote: false, media: [file] })) } });
      });
      await page.goto(`/task/${taskId}`);
      const bubble = page.getByTestId("task-detail-drawer").locator(".user-bubble").filter({ hasText: "See the list" });
      const link = bubble.locator(`a[href="${LINK}"]`);
      await expect(link).toBeVisible({ timeout: 20_000 });
      const attached = bubble.locator("a").filter({ hasText: ".txt" });
      for (const anchor of [link, attached]) {
        for (const hovered of [false, true]) {
          if (hovered) await anchor.hover();
          await reads(`${await anchor.innerText()}${hovered ? " under the pointer" : ""}`, anchor);
          await expect(anchor).toHaveCSS("text-decoration-line", "underline");
        }
      }
      await reads("code", bubble.locator("code"));
      const quote = bubble.locator("blockquote");
      await reads("quote", quote);
      expect(await lineContrast(quote), "line of the quote").toBeGreaterThanOrEqual(AA_GRAFICA);
      await reads("time", bubble.locator("p").last());
    });
  }
});
