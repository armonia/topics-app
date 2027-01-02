/**
 * REVIEW IN TWO PARTS, on the real server: the column reads `reviewPlace`, and the badge, the bell and the first part
 * say one number at every step of the same scene.
 *
 * @covers KANBAN-REVIEW-PARTS-01, KANBAN-REVIEW-CARD-01, KANBAN-REVIEW-PLACE-01
 */
import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { hermetic } from "./fixtures/hermetic";
import { seedBoardScene, openSceneBoard, type BoardScene } from "./helpers/board-scene";
import { resetPaneStore, seedProjectPane } from "./helpers/api-fixtures";
import { projectRow } from "./helpers/project-row";
import { openAddMenuItem } from "./helpers/add-menu";
import { VIDEO_ON } from "./video-evidence";
import { fetchWhole } from "./helpers/whole-answer";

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
/** Delivered with no question: in Review, under their own line, in no number. */
const others = (page: Page) => column(page).getByTestId("review-others");
const cardIn = (page: Page, part: (p: Page) => ReturnType<Page["locator"]>, key: string) => part(page).locator(`[data-task-card="${scene.ids[key]}"]`);

/**
 * Two ask and one has its checks running. The seeded «running» has no run behind it, and the server takes such a one back
 * from time to time (`clearStaleChecksRuns`): it is said again until the column has read it.
 */
const twoAskOneRuns = (page: Page, request: APIRequestContext) => expect(async () => {
  await checks(request, "export", "running");
  await expect(yours(page).getByTestId("review-yours-count")).toHaveText("2", { timeout: 2_500 });
  await expect(cardIn(page, moving, "export").getByTestId("review-at")).toHaveText("Controlli in corso", { timeout: 2_500 });
}).toPass({ timeout: 30_000 });

for (const size of SIZES) {
  test(`two parts at ${size.width}: the question once, the rest in short rows, nothing out of the column`, async ({ browser, request }) => {
    const context = await browser.newContext({ viewport: { width: size.width, height: size.height }, hasTouch: size.touch, isMobile: size.touch, locale: "it-IT", reducedMotion: "reduce" });
    const page = await context.newPage();
    try {
      await openSceneBoard(page, "all");
      await column(page).scrollIntoViewIfNeeded();
      await twoAskOneRuns(page, request);
      await expect(moving(page).getByTestId("review-moving-count")).toHaveText("1");
      const asks = cardIn(page, yours, "card");
      await expect(asks.getByTestId("review-ask")).toHaveText(QUESTION);
      await expect(asks.getByText(QUESTION), "the question is said once").toHaveCount(1);
      await expect(asks.getByTestId("review-answer-0"), "the asker's pick is filled, and says so").toHaveText("Riprova con un'altra carta · consigliata");
      await expect(cardIn(page, yours, "form").getByTestId("review-ask")).toHaveText("Va bene il testo «Ti rispondiamo entro domani»?");
      // The card is its four lines: nothing of the whole card is left on it.
      await expect(asks.locator('[data-testid^="card-"]:not([data-testid="card-more"])')).toHaveCount(0);
      await expect(asks.locator("input, img, video")).toHaveCount(0);
      const row = cardIn(page, moving, "export");
      await expect(row.getByTestId("review-at")).toHaveText("Controlli in corso");
      const [frame, last, heads] = [await column(page).boundingBox(), await row.boundingBox(), await yours(page).boundingBox()];
      expect(last!.x + last!.width).toBeLessThanOrEqual(frame!.x + frame!.width + 0.5);
      expect(last!.y, "what asks comes first").toBeGreaterThan(heads!.y + heads!.height - 1);
      expect(await column(page).evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
      if (size.touch) {
        expect((await row.boundingBox())!.height, "a finger's target").toBeGreaterThanOrEqual(44);
        const more = asks.getByTestId("card-more");
        await expect(more).toHaveCSS("opacity", "1");
        const box = (await more.boundingBox())!;
        expect(Math.min(box.width, box.height), "the menu is always there for a finger").toBeGreaterThanOrEqual(44);
      }
      // Scrolled to its end, the column ends above the field that floats over it.
      const body = column(page).getByTestId("kanban-column-body-review");
      const composer = page.getByTestId("board-task-composer").filter({ visible: true });
      await expect.poll(async () => {
        await body.evaluate((el) => { el.scrollTop = el.scrollHeight; });
        return (await composer.boundingBox())!.y - (await row.boundingBox())!.y - (await row.boundingBox())!.height;
      }, { message: "the last card is whole above the field" }).toBeGreaterThanOrEqual(8);
      // A short row opens the card, like the whole one.
      // The seeded «running» may be taken back while the row is being clicked (see `twoAskOneRuns`): said again then.
      await expect(async () => {
        await checks(request, "export", "running");
        await row.getByTestId("review-moving-row").click({ timeout: 2_500 });
      }).toPass({ timeout: 30_000 });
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
    await expect(page.getByTestId("board-count-review").first(), "the board's row in the sidebar").toHaveAttribute("data-notification-count", String(n), { timeout: 15_000 });
    await expect(page.getByTestId("inbox-count"), "the bell (HUBBR-06)").toHaveAttribute("data-notification-count", String(n), { timeout: 15_000 });
  };
  await twoAskOneRuns(page, request);
  await says(2);
  // The checks end and nobody else is coming: it stops moving with no reload, but nobody asked, so no number counts it.
  await checks(request, "export", "pass");
  await expect(cardIn(page, others, "export")).toBeVisible({ timeout: 15_000 });
  await expect(moving(page)).toHaveCount(0);
  await says(2);
  // They run again: it goes on by itself, and nobody counts it.
  await twoAskOneRuns(page, request);
  await says(2);
  // Its agent asks: it climbs to the person's and the three numbers follow.
  await ok(await request.post(`/api/test/tasks/${scene.ids.export}/anchored-comment`, {
    data: { author: "agent", messageId: "m-export", content: "```question\nMetto il foglio nel riepilogo del mese?\n- Sì\n- No\n```" },
  }), "export asks");
  await ok(await request.patch(`/api/boards/${scene.board.export}/tasks/${scene.ids.export}`, { data: { priority: 2 } }), "touch export");
  await expect(cardIn(page, yours, "export")).toBeVisible({ timeout: 15_000 });
  await says(3);
  // The checks that run take no question away: until it is answered it is the person's.
  await checks(request, "export", "running");
  await expect(cardIn(page, yours, "export").getByTestId("review-ask")).toHaveText("Metto il foglio nel riepilogo del mese?");
  await expect(moving(page)).toHaveCount(0);
  await says(3);
});

test("a server older than the field: the card is up to the person, with the generic sentence", async ({ page }) => {
  await page.route(/\/api\/all-boards\/tasks(\?|$)/, async (route) => {
    const res = await fetchWhole(route);
    const body = await res.text();
    await route.fulfill({ response: res, body: body.replace(/"reviewPlace":/g, '"reviewPlaceOfALaterServer":') });
  });
  await page.setViewportSize({ width: 1440, height: 900 });
  await openSceneBoard(page, "all");
  await expect(yours(page).getByTestId("review-yours-count")).toHaveText("2");
  await expect(moving(page)).toHaveCount(0);
  await expect(cardIn(page, others, "export").getByTestId("review-ask")).toHaveText("Il lavoro è finito: lo approvi?");
  await page.unrouteAll({ behavior: "ignoreErrors" });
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

/** The filled ones among a card's buttons: the green of a decision. */
const filled = (card: ReturnType<Page["locator"]>) => card.locator("button.bg-emerald-700");

test("one button is filled; approve and correct are in the menu when the question has its own options", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await openSceneBoard(page, "all");
  const asks = cardIn(page, yours, "card");
  await expect(filled(asks)).toHaveText(["Riprova con un'altra carta · consigliata"]);
  await expect(asks.getByTestId("task-choice-accept")).toHaveCount(0);
  // The «…» is under the pointer and on focus, never at rest.
  const more = asks.getByTestId("card-more");
  await page.mouse.move(2, 2);
  await expect(more).toHaveCSS("opacity", "0");
  await asks.hover();
  await expect(more).toHaveCSS("opacity", "1");
  await more.click();
  const menu = page.getByTestId("card-menu");
  await expect(menu.getByTestId("task-choice-accept")).toHaveText("Approva");
  await menu.getByTestId("review-correct").click();
  const field = asks.getByTestId("review-reply-field");
  await expect(field).toBeFocused();
  await page.keyboard.type("Prova con un bonifico");
  await page.keyboard.press("Escape");
  await expect(field).toHaveCount(0);
  await expect(page.getByTestId("task-drawer-body"), "Escape closes the field, not more").toHaveCount(0);

  // An open question with no options: approve, or answer it; and what was typed is kept.
  const form = cardIn(page, yours, "form");
  await expect(filled(form), "the asker recommended nothing: neither is filled").toHaveCount(0);
  await expect(form.getByTestId("task-choice-accept")).toHaveText("Approva");
  await expect(form.getByTestId("review-correct")).toHaveText("Rispondi");
  await form.getByTestId("review-correct").click();
  await expect(form.getByTestId("review-reply-field")).toBeFocused();
  await page.keyboard.type("Meglio «entro oggi»");
  await page.keyboard.press("Enter");
  await expect(form, "the answer sends it back to work").toHaveCount(0, { timeout: 15_000 });
  await asks.hover();
  await more.click();
  await menu.getByTestId("review-correct").click();
  await expect(field).toHaveValue("Prova con un bonifico");
});

test("a finished card with no question: approve filled, correct beside it, the other exits in the menu", async ({ page, request }) => {
  await checks(request, "export", "pass");
  await page.setViewportSize({ width: 1440, height: 900 });
  await openSceneBoard(page, "all");
  // Nobody asked anything: it is whole, with its buttons, under the line of what does not wait for the person.
  const card = cardIn(page, others, "export");
  await expect(cardIn(page, yours, "export")).toHaveCount(0);
  await expect(filled(card), "the card's own action: filled, and nobody's recommendation").toHaveText(["Approva"]);
  await expect(card.getByTestId("review-correct")).toHaveText("Rimanda");
  await card.getByTestId("card-more").focus();
  await expect(card.getByTestId("card-more")).toHaveCSS("opacity", "1");
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("card-menu")).toBeVisible();
  await expect(page.getByTestId("card-menu").getByTestId("review-correct"), "a button on the card is not said twice").toHaveCount(0);
  await page.keyboard.press("Escape");
  await card.getByTestId("task-choice-accept").click();
  await expect(page.getByTestId("kanban-column-review").locator(`[data-task-card="${scene.ids.export}"]`)).toHaveCount(0, { timeout: 15_000 });
});

test("a card of the CI phase with a question is up to the person, in Review, and the numbers agree", async ({ page }) => {
  // Only an approval writes the phase, and it takes a branch and a queue: here it is on the wire, over the server's own place.
  await page.route(/\/api\/all-boards\/tasks(\?|$)/, async (route) => {
    const res = await fetchWhole(route);
    if (!res.ok()) { await route.fulfill({ response: res }); return; }
    const body = (await res.json()) as { tasks?: { id: string }[] } | { id: string }[];
    for (const t of Array.isArray(body) ? body : body.tasks ?? []) if (t.id === scene.ids.form) Object.assign(t, { stage: "ci" });
    await route.fulfill({ response: res, json: body });
  });
  await page.setViewportSize({ width: 1440, height: 900 });
  await openSceneBoard(page, "all");
  await expect(cardIn(page, yours, "form").getByTestId("review-ask")).toBeVisible();
  await expect(page.getByTestId("kanban-column-ci")).toHaveCount(0);
  // The seeded «checks running» has no run behind it, and the server may take it back: whatever the number is, it is one.
  await expect(async () => {
    const n = await yours(page).getByTestId("review-yours-count").innerText();
    expect(Number(n)).toBeGreaterThanOrEqual(2);
    expect(await page.locator('[role="tab"][data-pane-id="__board__"]').getByTestId("tab-board-count-review").getAttribute("data-notification-count"), "the badge").toBe(n);
  }).toPass({ timeout: 20_000 });
  await page.unrouteAll({ behavior: "ignoreErrors" });
});
