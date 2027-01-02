/**
 * AN ANSWER GOES TO THE QUESTION IT WAS PRESSED ON. The next question opens where the one just answered was, so a quick
 * second tap falls on its button, and a press held while the question changes lifts on it. Neither may answer it.
 *
 * @covers KANBAN-FOR-YOU-LIST-01, KANBAN-REVIEW-DECIDE-01
 */
import { expect, test, type Browser, type Locator, type Page } from "@playwright/test";
import { resetPaneStore } from "./helpers/api-fixtures";
import { openSceneBoard } from "./helpers/board-scene";
import { seedDecideScene, type DecideScene } from "./helpers/decide-scene";
import { hermetic } from "./fixtures/hermetic";

hermetic(test, { boardOpens: "for-you" });
test.describe.configure({ timeout: 120_000 });

type Pointer = "mouse" | "finger";
const SIZE = { mouse: { width: 1440, height: 900 }, finger: { width: 390, height: 844 } } as const;

let scene: DecideScene;
test.beforeEach(async ({ request }) => { await resetPaneStore(request, []); });
test.afterEach(async () => { await scene?.dispose(); });

async function open(browser: Browser, pointer: Pointer, board: "forYou" | "all") {
  const context = await browser.newContext({
    viewport: SIZE[pointer], locale: "it-IT", reducedMotion: "reduce", ...(pointer === "finger" ? { hasTouch: true, isMobile: true } : {}),
  });
  const page = await context.newPage();
  // The pause is a clock. Held still, a quick second tap is quick on a slow machine too.
  await page.clock.install();
  await openSceneBoard(page, board);
  return { context, page };
}

const request = (page: Page) => page.getByTestId("for-you-request");
const first = (within: Locator) => within.locator('[data-answer-option="0"]');
const still = async (page: Page) => page.clock.pauseAt(await page.evaluate(() => Date.now() + 50));
/** The pause goes by, and the clock walks again. */
const later = async (page: Page) => { await page.clock.runFor(600); await page.clock.resume(); };
const ready = (button: Locator) => expect(button).not.toHaveAttribute("aria-disabled", "true");

async function spot(button: Locator): Promise<[number, number]> {
  const box = (await button.boundingBox())!;
  return [box.x + 12, box.y + box.height / 2];
}

const middle = async (button: Locator) => { await ready(button); return spot(button); };

const press = (page: Page, pointer: Pointer, [x, y]: [number, number]) => (pointer === "finger" ? page.touchscreen.tap(x, y) : page.mouse.click(x, y));

/**
 * Where the second tap lands. Under the thumb it is the same point, and the answers of the next question must be there, or
 * it would prove nothing; on a computer they can stand a line away, and the worst case is the pointer on them already.
 */
async function again(page: Page, pointer: Pointer, at: [number, number], next: Locator): Promise<[number, number]> {
  if (pointer === "mouse") return spot(next);
  await expect.poll(() => page.evaluate(([x, y]) => !!document.elementFromPoint(x, y)?.closest("[data-answer-option]"), at), { message: "control: an answer of the next question is under the tap" }).toBe(true);
  return at;
}

/** Down now, up later: the page has the time to change the question in between. */
async function hold(page: Page, browser: Browser, pointer: Pointer, [x, y]: [number, number]): Promise<(at: [number, number]) => Promise<void>> {
  if (pointer === "mouse") {
    await page.mouse.move(x, y);
    await page.mouse.down();
    return async ([toX, toY]) => { await page.mouse.move(toX, toY); await page.mouse.up(); };
  }
  if (browser.browserType().name() === "chromium") {
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] });
    return async () => { await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] }); };
  }
  // WebKit has no finger that stays down from here: its events, with the click where it lifts, as the phone sends it.
  const send = (type: string) => page.evaluate(([t, px, py]) => {
    const target = document.elementFromPoint(px as number, py as number)!;
    const at = { bubbles: true, cancelable: true, composed: true, clientX: px as number, clientY: py as number, detail: 1 };
    target.dispatchEvent(t === "click" ? new MouseEvent("click", at) : new PointerEvent(t as string, { ...at, pointerType: "touch", isPrimary: true }));
  }, [type, x, y] as const);
  await send("pointerdown");
  return async () => { await send("pointerup"); await send("click"); };
}

for (const pointer of ["mouse", "finger"] as const) {
  test(`${pointer}: the second of a quick two answers neither the next question nor the next request`, async ({ browser, request: api }) => {
    scene = await seedDecideScene(api, browser, ["reminder", "form", "digest"]);
    const { context, page } = await open(browser, pointer, "forYou");
    try {
      await page.locator(`[data-for-you-row="${scene.ids.reminder}"]`).getByTestId("for-you-row").click();
      const ask = request(page).getByTestId("for-you-ask");
      await expect(ask).toContainText("1 di 2");

      // The two questions of one card.
      let at = await middle(first(request(page)));
      await still(page);
      await press(page, pointer, at);
      await expect(ask).toContainText("2 di 2");
      await press(page, pointer, await again(page, pointer, at, first(request(page))));
      await later(page);
      await ready(first(request(page)));
      await expect(ask, "the second question still asks").toContainText("2 di 2");
      await expect(request(page)).toHaveAttribute("data-task-id", scene.ids.reminder!);

      // A press after the pause answers, and the next request opens.
      await press(page, pointer, await middle(first(request(page))));
      await expect(request(page)).toHaveAttribute("data-task-id", scene.ids.form!);

      // Two requests.
      at = await middle(first(request(page)));
      await still(page);
      await press(page, pointer, at);
      await expect(request(page)).toHaveAttribute("data-task-id", scene.ids.digest!);
      await press(page, pointer, await again(page, pointer, at, first(request(page))));
      await later(page);
      await ready(first(request(page)));
      await expect(request(page), "the next request still asks").toHaveAttribute("data-task-id", scene.ids.digest!);

      // What left, once «Undo» is over: one answer each, and none for the last.
      await page.clock.runFor(9_000);
      await expect.poll(() => scene.words("form"), { timeout: 30_000 }).toEqual(["Domani (consigliata)"]);
      await expect.poll(async () => (await scene.words("reminder")).length, { timeout: 30_000 }).toBe(1);
      expect(await scene.words("digest")).toEqual([]);
      expect(await scene.status("digest")).toBe("review");
    } finally { await context.close(); }
  });

  test(`${pointer}: a press held while the question changes answers neither`, async ({ browser, request: api }) => {
    scene = await seedDecideScene(api, browser, ["reminder", "form", "digest"]);
    const { context, page } = await open(browser, pointer, "forYou");
    try {
      const ask = request(page).getByTestId("for-you-ask");
      // Clicked as a key clicks it, with no pointer, while the first one is down.
      const byAnotherWay = (at: number) => request(page).locator(`[data-answer-option="${at}"]`).evaluate((el) => { (el as HTMLElement).click(); });

      await page.locator(`[data-for-you-row="${scene.ids.reminder}"]`).getByTestId("for-you-row").click();
      await expect(ask).toContainText("1 di 2");
      let at = await middle(first(request(page)));
      let lift = await hold(page, browser, pointer, at);
      await byAnotherWay(1);
      await expect(ask).toContainText("2 di 2");
      await ready(first(request(page)));
      await lift(await again(page, pointer, at, first(request(page))));
      await expect(ask, "the next question still asks").toContainText("2 di 2");

      await press(page, pointer, await middle(first(request(page))));
      await expect(request(page)).toHaveAttribute("data-task-id", scene.ids.form!);
      at = await middle(first(request(page)));
      lift = await hold(page, browser, pointer, at);
      await byAnotherWay(1);
      await expect(request(page)).toHaveAttribute("data-task-id", scene.ids.digest!);
      await ready(first(request(page)));
      await lift(await again(page, pointer, at, first(request(page))));
      // A whole press after it is heard, so the one before had its time.
      await page.getByTestId("review-answer-later").click();
      await expect(page.locator(`[data-for-you-row="${scene.ids.digest}"][data-answered]`)).toHaveCount(0);
      expect(await scene.words("digest")).toEqual([]);
    } finally { await context.close(); }
  });
}

test("the card of the columns and its page: the second of a quick two does not answer the second question", async ({ browser, request: api }) => {
  scene = await seedDecideScene(api, browser, ["reminder"]);
  const { context, page } = await open(browser, "mouse", "all");
  try {
    await page.getByTestId("board-page").getByText("Tutte le card").click();
    const card = page.getByTestId("kanban-column-review").filter({ visible: true }).locator(`[data-task-card="${scene.ids.reminder}"]`);
    const ask = card.getByTestId("review-ask");
    await expect(ask).toContainText("1 di 2");
    const at = await middle(first(card.getByTestId("review-answers")));
    await still(page);
    await press(page, "mouse", at);
    await expect(ask).toContainText("2 di 2");
    await press(page, "mouse", await spot(first(card.getByTestId("review-answers"))));
    await later(page);
    await ready(first(card.getByTestId("review-answers")));
    await expect(ask).toContainText("2 di 2");
    await expect(card.getByTestId("review-said")).toHaveCount(0);
    await expect(page.getByTestId("task-detail-drawer"), "the card's page stays closed").toHaveCount(0);
    expect(await scene.words("reminder")).toEqual([]);
  } finally { await context.close(); }
});
