/**
 * REVIEW IN TWO PARTS, on the real server: the column reads `reviewPlace`, and the badge, the bell and the first part
 * say one number at every step of the same scene.
 *
 * @covers KANBAN-REVIEW-PARTS-01, KANBAN-REVIEW-PLACE-01
 */
import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { hermetic } from "./fixtures/hermetic";
import { seedBoardScene, openSceneBoard, type BoardScene } from "./helpers/board-scene";
import { resetPaneStore, seedProjectPane } from "./helpers/api-fixtures";
import { projectRow } from "./helpers/project-row";
import { openAddMenuItem } from "./helpers/add-menu";
import { VIDEO_ON } from "./video-evidence";

hermetic(test);
test.use({ video: VIDEO_ON });
test.describe.configure({ timeout: 120_000 });

const QUESTION = "Quale messaggio mostro quando la carta è rifiutata?";
const SIZES = [
  { width: 390, height: 844, touch: true },
  { width: 834, height: 1112, touch: true },
  { width: 1440, height: 900, touch: false },
];

let scene: BoardScene;

const ok = async (res: Awaited<ReturnType<APIRequestContext["post"]>>, what: string) => expect(res.ok(), `${what}: ${res.status()} ${await res.text()}`).toBe(true);
/** The test route writes and tells no window; the harmless PATCH after it is what broadcasts the card, as a real run of the checks does. */
async function checks(request: APIRequestContext, key: string, state: "running" | "pass" | "fail"): Promise<void> {
  await ok(await request.post(`/api/test/tasks/${scene.ids[key]}/checks`, { data: { state } }), `checks ${key}`);
  await ok(await request.patch(`/api/boards/${scene.board[key]}/tasks/${scene.ids[key]}`, { data: { priority: 3 } }), `touch ${key}`);
}

/** `form` asks with a sentence, `card` asks with two answers, `export` waits for its checks. */
test.beforeEach(async ({ request }, info) => {
  // No pane kept: with the board alone in the store a new phone opens on the list, over it.
  await resetPaneStore(request, []);
  scene = await seedBoardScene(request, `review-parts-${info.workerIndex}`);
  await ok(await request.post(`/api/test/tasks/${scene.ids.card}/anchored-comment`, {
    data: { author: "agent", messageId: "m-card", content: `\`\`\`question\n${QUESTION}\n- Riprova con un'altra carta (consigliata)\n- Chiama la banca\n\`\`\`` },
  }), "question");
  await checks(request, "export", "running");
});
test.afterEach(async ({ request }) => { await scene?.dispose(request); });

const column = (page: Page) => page.getByTestId("kanban-column-review").filter({ visible: true });
const yours = (page: Page) => column(page).getByTestId("review-yours");
const moving = (page: Page) => column(page).getByTestId("review-moving");
const cardIn = (page: Page, part: (p: Page) => ReturnType<Page["locator"]>, key: string) => part(page).locator(`[data-task-card="${scene.ids[key]}"]`);

for (const size of SIZES) {
  test(`two parts at ${size.width}: the question once, the rest in short rows, nothing out of the column`, async ({ browser }) => {
    const context = await browser.newContext({ viewport: { width: size.width, height: size.height }, hasTouch: size.touch, isMobile: size.touch, locale: "it-IT", reducedMotion: "reduce" });
    const page = await context.newPage();
    try {
      await openSceneBoard(page, "all");
      await column(page).scrollIntoViewIfNeeded();
      await expect(yours(page).getByTestId("review-yours-count")).toHaveText("2");
      await expect(moving(page).getByTestId("review-moving-count")).toHaveText("1");
      const asks = cardIn(page, yours, "card");
      await expect(asks.getByTestId("review-ask")).toHaveText(QUESTION);
      await expect(asks.getByText(QUESTION), "the question is said once").toHaveCount(1);
      await expect(asks.getByTestId("review-answer-0"), "the mark is the fill, not a word").toHaveText("Riprova con un'altra carta");
      await expect(cardIn(page, yours, "form").getByTestId("review-ask")).toHaveText("Va bene il testo «Ti rispondiamo entro domani»?");
      const row = cardIn(page, moving, "export");
      await expect(row.getByTestId("review-at")).toHaveText("Controlli in corso");
      const [frame, last, heads] = [await column(page).boundingBox(), await row.boundingBox(), await yours(page).boundingBox()];
      expect(last!.x + last!.width).toBeLessThanOrEqual(frame!.x + frame!.width + 0.5);
      expect(last!.y, "what asks comes first").toBeGreaterThan(heads!.y + heads!.height - 1);
      expect(await column(page).evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
      if (size.touch) expect((await row.boundingBox())!.height, "a finger's target").toBeGreaterThanOrEqual(44);
      // A short row opens the card, like the whole one.
      await row.scrollIntoViewIfNeeded();
      await row.getByTestId("review-moving-row").click();
      await expect(page.getByTestId("task-drawer-body").or(page.getByTestId("task-details-toggle")).first()).toBeVisible();
    } finally { await context.close(); }
  });
}

test("the badge, the bell and the first part say one number, and a card that starts asking moves by itself", async ({ page, request }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await openSceneBoard(page, "all");
  const badge = page.locator('[role="tab"][data-pane-id="__board__"]').getByTestId("tab-board-count-review");
  const says = async (n: number) => {
    await expect(yours(page).getByTestId("review-yours-count")).toHaveText(String(n), { timeout: 15_000 });
    await expect(badge, "the board's badge").toHaveAttribute("data-notification-count", String(n), { timeout: 15_000 });
    await expect(page.getByTestId("inbox-count"), "the bell").toHaveAttribute("data-notification-count", String(n), { timeout: 15_000 });
  };
  await says(2);
  await expect(cardIn(page, moving, "export")).toBeVisible();
  // The checks end and nobody else is coming: it is the person's, with no reload.
  await checks(request, "export", "pass");
  await expect(cardIn(page, yours, "export")).toBeVisible({ timeout: 15_000 });
  await expect(moving(page)).toHaveCount(0);
  await says(3);
  // They run again: it goes on by itself, and nobody counts it.
  await checks(request, "export", "running");
  await expect(cardIn(page, moving, "export").getByTestId("review-at")).toHaveText("Controlli in corso", { timeout: 15_000 });
  await says(2);
});

test("a server older than the field: the card is up to the person, with the generic sentence", async ({ page }) => {
  await page.route(/\/api\/all-boards\/tasks(\?|$)/, async (route) => {
    const res = await route.fetch();
    const body = await res.text();
    await route.fulfill({ response: res, body: body.replace(/"reviewPlace":/g, '"reviewPlaceOfALaterServer":') });
  });
  await page.setViewportSize({ width: 1440, height: 900 });
  await openSceneBoard(page, "all");
  await expect(yours(page).getByTestId("review-yours-count")).toHaveText("3");
  await expect(moving(page)).toHaveCount(0);
  await expect(cardIn(page, yours, "export").getByTestId("review-ask")).toHaveText("Il lavoro è finito: lo approvi?");
});

test("in one project, «when do you want to decide?» writes that project's own merge switch", async ({ page, request }) => {
  const board = scene.board.form!;
  const settings = `/api/boards/${board}/settings`;
  await ok(await request.patch(settings, { data: { dispatchUseWorktree: true } }), "settings");
  await page.setViewportSize({ width: 1440, height: 900 });
  await seedProjectPane(request, scene.pathOf("sito-vetrina"));
  await page.goto("/");
  await projectRow(page, /sito-vetrina/).click();
  await expect(page.getByTestId("project-window")).toBeVisible();
  await (await openAddMenuItem(page, "new-tab-create-kanban")).click();
  await yours(page).getByTestId("review-when-open").click();
  // A new board merges nothing by itself.
  await expect(page.getByTestId("review-when-always")).toHaveAttribute("aria-checked", "true");
  await page.getByTestId("review-when-needed").click();
  await expect.poll(async () => ((await (await request.get(settings)).json()) as { dispatchAutoMerge: boolean }).dispatchAutoMerge).toBe(true);
  await yours(page).getByTestId("review-when-open").click();
  await expect(page.getByTestId("review-when-needed")).toHaveAttribute("aria-checked", "true");
});
