/**
 * EVERYTHING IS DECIDED ON THE CARD, on the real server and on the shapes its writers leave: answering, «Other», two
 * questions, approving and taking it back, sending back with words, «Change», a picture made large. The card's own page
 * is never opened, and what was said is read back from the thread.
 *
 * @covers KANBAN-REVIEW-DECIDE-01, KANBAN-REVIEW-CARD-01
 */
import { expect, test, type Browser, type BrowserContext, type Page } from "@playwright/test";
import { hermetic } from "./fixtures/hermetic";
import { openSceneBoard } from "./helpers/board-scene";
import { resetPaneStore } from "./helpers/api-fixtures";
import { seedDecideScene, type DecideScene } from "./helpers/decide-scene";
import { VIDEO_ON } from "./video-evidence";

hermetic(test);
test.use({ video: VIDEO_ON });
test.describe.configure({ timeout: 180_000 });

const SIZES = [
  { width: 390, height: 844, touch: true },
  { width: 834, height: 1112, touch: true },
  { width: 1440, height: 900, touch: false },
] as const;

let scene: DecideScene;
test.beforeEach(async ({ request }) => { await resetPaneStore(request, []); });
test.afterEach(async () => { await scene?.dispose(); });

const column = (page: Page) => page.getByTestId("kanban-column-review").filter({ visible: true });
const yours = (page: Page) => column(page).getByTestId("review-yours");
/** «N more that do not wait for you»: whole cards, with their buttons, in no number. */
const others = (page: Page) => column(page).getByTestId("review-others");
/** A finished work whose delivery asks nobody anything; the rest of the scene asks the person. */
const DELIVERED: ReadonlySet<string> = new Set(["prices", "export", "shoulders"]);
/** Looked for only where the rule puts it: in the other part it is not found. */
const card = (page: Page, key: string, part = DELIVERED.has(key) ? others : yours) => part(page).locator(`[data-task-card="${scene.ids[key]}"]`);
const said = (page: Page, key: string) => card(page, key).getByTestId("review-said");
/** A button by its name, with or without the small word that marks the asker's pick: what each one says is asserted by itself. */
const answer = (page: Page, key: string, name: string) => card(page, key).getByTestId("review-answers").getByRole("button", { name: new RegExp(`^${name}( · consigliata)?$`) });

async function open(browser: Browser, size: { width: number; height: number; touch: boolean }): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext({
    viewport: { width: size.width, height: size.height }, hasTouch: size.touch,
    ...(size.touch && browser.browserType().name() !== "firefox" ? { isMobile: true } : {}), locale: "it-IT", reducedMotion: "reduce",
  });
  const page = await context.newPage();
  await openSceneBoard(page, "all");
  await column(page).scrollIntoViewIfNeeded();
  return { context, page };
}
const pageNeverOpened = (page: Page) => expect(page.getByTestId("task-detail-drawer"), "the card's page stays closed").toHaveCount(0);

for (const size of SIZES) {
  test(`answers at ${size.width}: an option, «Change», «Other», two questions`, async ({ browser, request }) => {
    scene = await seedDecideScene(request, browser, ["form", "theme", "reminder", "digest"]);
    const { context, page } = await open(browser, size);
    try {
      // The question whole, the recommended answer first and the only filled one.
      await expect(card(page, "form").getByTestId("review-ask")).toHaveText("Entro quando promettiamo una risposta?");
      const buttons = card(page, "form").getByTestId("review-answers").getByRole("button");
      await expect(buttons, "the asker's pick says so").toHaveText(["Domani · consigliata", "Due giorni", "Altro"]);
      await expect(buttons.first()).toHaveClass(/bg-emerald-700/);
      await expect(card(page, "form").getByTestId("review-title")).toHaveText("Modulo di contatto");

      // An option: it is said in place, the card under it does not move, and the words are in the thread.
      const below = async () => (await card(page, "theme").boundingBox())!.y;
      const before = await below();
      const count = Number(await yours(page).getByTestId("review-yours-count").innerText());
      await answer(page, "form", "Due giorni").click();
      await expect(said(page, "form")).toHaveText("Due giorni, l'agente riprende");
      expect(Math.abs((await below()) - before), "the card below stays under the finger").toBeLessThanOrEqual(1);
      // The server touches the last card: by its order it would climb to the top and push the others down.
      expect((await request.patch(`/api/boards/${scene.board.digest}/tasks/${scene.ids.digest}`, { data: { text: "Riepilogo settimanale" } })).ok()).toBe(true);
      await expect(card(page, "digest").getByTestId("review-title")).toHaveText("Riepilogo settimanale");
      expect(Math.abs((await below()) - before), "and nothing climbs over it").toBeLessThanOrEqual(1);
      await expect(yours(page).getByTestId("review-yours-count"), "answered, it waits no more").toHaveText(String(count - 1));
      await expect.poll(() => scene.words("form")).toEqual(["Due giorni"]);

      // «Change»: the answers are back, and the agent is told both.
      await card(page, "form").getByTestId("review-change").click();
      await answer(page, "form", "Domani").click();
      await expect(said(page, "form")).toContainText("Domani");
      await expect.poll(async () => (await scene.words("form")).at(-1)).toBe("Cambio la risposta di prima.\nAvevo detto: Due giorni\nOra dico: Domani (consigliata)");
      await expect(card(page, "form"), "then it leaves the first part").toHaveCount(0, { timeout: 15_000 });

      // «Other»: a field in place, whose draft is of this card alone.
      await answer(page, "digest", "Altro").click();
      const field = card(page, "digest").getByTestId("review-reply-field");
      await expect(field).toBeFocused();
      await field.fill("Il primo del mese, solo se ci sono ordini");
      await answer(page, "theme", "Altro").click();
      await expect(card(page, "theme").getByTestId("review-reply-field")).toHaveValue("");
      await page.keyboard.press("Escape");
      await expect(card(page, "theme").getByTestId("review-reply-field")).toHaveCount(0);
      await card(page, "digest").getByTestId("card-reply-send").click();
      await expect(said(page, "digest")).toContainText("Il primo del mese");
      await expect.poll(() => scene.words("digest")).toEqual(["Il primo del mese, solo se ci sono ordini"]);

      // Two questions: the first sends nothing, one can go back, and they leave together.
      const ask = card(page, "reminder").getByTestId("review-ask");
      await expect(ask).toHaveText("A che ora parte il promemoria? 1 di 2");
      await answer(page, "reminder", "Alle 18").click();
      await expect(ask).toHaveText("Mando il promemoria anche a chi ha prenotato oggi? ‹ 2 di 2");
      expect(await scene.words("reminder"), "nothing leaves after the first").toEqual([]);
      await card(page, "reminder").getByTestId("review-step-back").click();
      await answer(page, "reminder", "Alle 9").click();
      await expect(ask).toHaveText("Mando il promemoria anche a chi ha prenotato oggi? ‹ 2 di 2");
      // Buttons that take the place of others rest for the reflex time (`REFLEX_MS`): a person reads before pressing.
      await expect(answer(page, "reminder", "No")).not.toHaveAttribute("aria-disabled", "true");
      await answer(page, "reminder", "No").click();
      await expect(said(page, "reminder")).toHaveText("2 risposte date, l'agente riprende");
      await expect.poll(() => scene.words("reminder")).toEqual(["A che ora parte il promemoria?\n→ Alle 9\n\nMando il promemoria anche a chi ha prenotato oggi?\n→ No"]);
      await pageNeverOpened(page);
    } finally { await context.close(); }
  });

  for (const whole of [false, true]) {
  test(`decisions at ${size.width}: approve and take it back, send back with words, a picture made large${whole ? " @nightly @webkit-only" : ""}`, async ({ browser, request }) => {
    scene = await seedDecideScene(request, browser, ["theme", "prices", "disk", "export"]);
    const { context, page } = await open(browser, size);
    try {
      // What it changes, and the proof beside it.
      await expect(card(page, "prices").getByTestId("review-ask")).toHaveText("I tre piani si leggono interi, uno sotto l'altro.");
      const thumb = card(page, "prices").getByTestId("review-picture");
      const [ask, proof] = [await card(page, "prices").getByTestId("review-ask").boundingBox(), await thumb.boundingBox()];
      expect(proof!.x, "beside the words, not under them").toBeGreaterThanOrEqual(ask!.x + ask!.width);

      // Approve, and take it back in time: nothing has left.
      await answer(page, "export", "Approva").click();
      await expect(said(page, "export")).toContainText(/Approvata, Parte fra \d secondi/);
      await card(page, "export").getByTestId("review-undo").click();
      await expect(answer(page, "export", "Approva")).toBeVisible();
      expect(await scene.status("export")).toBe("review");

      // Reloaded inside the pause: the choice never left, the card is as it was.
      await answer(page, "export", "Approva").click();
      await expect(said(page, "export")).toBeVisible();
      await page.reload();
      await openSceneBoard(page, "all");
      await expect(answer(page, "export", "Approva")).toBeVisible({ timeout: 30_000 });
      const reloadedAt = Date.now();

      // Send back: the words travel in `comment`, and arrive.
      await answer(page, "prices", "Rimanda").click();
      const field = card(page, "prices").getByTestId("review-reply-field");
      await expect(field).toBeFocused();
      await expect(card(page, "prices").getByTestId("review-answers"), "the field takes the buttons' place").toHaveCount(0);
      await field.fill("Il prezzo del secondo va a capo");
      const sent = page.waitForRequest((r) => r.method() === "POST" && r.url().endsWith(`/tasks/${scene.ids.prices}/review`));
      // With a keyboard the words leave with Enter, with a finger from the button.
      await expect(card(page, "prices").getByTestId("card-reply-send"), "the words are in the card").toBeEnabled();
      if (size.touch) await card(page, "prices").getByTestId("card-reply-send").click();
      else await field.press("Enter");
      expect((await sent).postDataJSON()).toEqual({ decision: "reject", comment: "Il prezzo del secondo va a capo" });
      await expect.poll(() => scene.words("prices")).toEqual(["Il prezzo del secondo va a capo"]);
      await expect.poll(() => scene.status("prices")).not.toBe("review");

      // A picture, large over the board, with the answer under it.
      await card(page, "theme").getByTestId("review-picture").last().click();
      const viewer = page.getByTestId("answer-viewer");
      await expect(viewer).toBeVisible();
      await expect(viewer.getByTestId("viewer-answer-1")).toBeInViewport();
      if (size.width < 768) await expect(viewer.getByTestId("viewer-answer-0"), "one at a time: the touched one").not.toBeInViewport();
      const shown = (await viewer.getByRole("img", { name: "Blu notte" }).boundingBox())!;
      expect(shown.width, "it is really large").toBeGreaterThan(size.width >= 1000 ? 480 : size.width >= 768 ? 340 : 350);
      await page.keyboard.press("Escape");
      await expect(viewer).toHaveCount(0);
      await card(page, "theme").getByTestId("review-picture").last().click();
      await viewer.getByTestId("viewer-answer-1").click();
      await expect(viewer).toHaveCount(0);
      await expect(said(page, "theme")).toContainText("Blu notte");
      await expect.poll(() => scene.words("theme")).toEqual(["Blu notte"]);

      // What cannot be undone waits, then leaves by itself; the explanation is on the button and in the words.
      await card(page, "disk").getByTestId("review-answer-0").click();
      await expect(said(page, "disk")).toContainText("I giochi vecchi, Parte fra");
      expect(await scene.words("disk"), "not yet").toEqual([]);
      await expect.poll(() => scene.words("disk"), { timeout: 15_000 }).toEqual(["I giochi vecchi (111 GB, si riscaricano) (consigliata)"]);
      await expect(card(page, "disk").getByTestId("review-change"), "too late to change it").toHaveCount(0);

      // Long after the pause, the choice made before the reload has still not left. An approval left alone is not
      // waited for here: what it sends is `useCardDecision.approve.test.tsx`, what that does `landing/tests/approve.rs`.
      await expect.poll(() => Date.now() - reloadedAt, { timeout: 15_000 }).toBeGreaterThan(6_000);
      expect(await scene.status("export")).toBe("review");
      // Left alone, the approval goes too.
      if (whole) {
        // The card answered before leaves about now: a press the column moves away from is dropped, and given again.
        await expect(async () => {
          await answer(page, "export", "Approva").click({ timeout: 2_000 });
          await expect(said(page, "export")).toBeVisible({ timeout: 1_000 });
        }).toPass({ timeout: 15_000 });
        await expect.poll(() => scene.status("export"), { timeout: 20_000 }).toBe("done");
      }
      await pageNeverOpened(page);
    } finally { await context.close(); }
  });
  }
}

test("the scene of the study keeps four whole cards on a computer and three on a phone", async ({ browser, request }) => {
  scene = await seedDecideScene(request, browser);
  for (const [size, least] of [[SIZES[2], 4], [SIZES[0], 3]] as const) {
    const { context, page } = await open(browser, size);
    try {
      // Nine cards: six ask the person and are the number, the three deliveries follow under their own line.
      await expect(yours(page).locator("[data-task-card]")).toHaveCount(6);
      await expect(yours(page).getByTestId("review-yours-count")).toHaveText("6");
      await expect(others(page).locator("[data-task-card]")).toHaveCount(3);
      const drawn = column(page).getByTestId("review-yours").or(others(page)).locator("[data-task-card]");
      await expect(drawn).toHaveCount(9);
      // The pictures of the cards further down load only when approached: asked for now, so the cards are measured whole.
      await page.evaluate(() => { for (const i of document.querySelectorAll<HTMLImageElement>('[data-testid="review-picture"] img')) i.loading = "eager"; });
      await expect.poll(() => page.evaluate(() => [...document.querySelectorAll<HTMLImageElement>('[data-testid="review-picture"] img')].every((i) => i.complete)), { message: "the pictures are in" }).toBe(true);
      expect(await drawn.evaluateAll((els) => els.map((el) => el.getAttribute("data-task-card"))), "the order of the drawing, what asks first").toEqual(["form", "theme", "disk", "reminder", "digest", "fall", "prices", "export", "shoulders"].map((k) => scene.ids[k]));
      const floor = (await page.getByTestId("board-task-composer").filter({ visible: true }).boundingBox())!.y;
      const boxes = await drawn.evaluateAll((els) => els.map((el) => { const r = el.getBoundingClientRect(); return { bottom: r.bottom, right: r.right, inner: el.scrollWidth - el.clientWidth }; }));
      const whole = boxes.filter((b) => b.bottom <= floor).length;
      console.log(`[decide] whole cards at ${size.width}x${size.height}: ${whole}`);
      expect(whole).toBeGreaterThanOrEqual(least);
      expect(Math.max(...boxes.map((b) => b.inner)), "nothing is cut on the side").toBeLessThanOrEqual(1);
    } finally { await context.close(); }
  }
});

test("a press the column moves away from answers nothing and does not open the card", async ({ browser, request }) => {
  scene = await seedDecideScene(request, browser, ["theme", "export"]);
  const { context, page } = await open(browser, SIZES[2]);
  try {
    const approve = answer(page, "export", "Approva");
    await approve.scrollIntoViewIfNeeded();
    const box = (await approve.boundingBox())!;
    const [x, y] = [box.x + box.width / 2, box.y + box.height / 2];
    await page.mouse.move(x, y);
    await page.mouse.down();
    // The card slides down by little more than its button: the pointer is left on the card, above it.
    const drop = Math.round(box.height / 2) + 6;
    await card(page, "export").evaluate((el, px) => { (el as HTMLElement).style.translate = `0 ${px}px`; }, drop);
    const under = () => card(page, "export").evaluate((el, [px, py]) => {
      const hit = document.elementFromPoint(px, py);
      return { card: el.contains(hit), command: !!hit?.closest("button") };
    }, [x, y] as const);
    await expect.poll(under, { message: "control: on the card, beside the button" }).toEqual({ card: true, command: false });
    await page.mouse.up();
    // A whole press after it is heard, so the one before had its time.
    await approve.click();
    await expect(said(page, "export")).toContainText("Parte fra");
    await pageNeverOpened(page);
    await card(page, "export").getByTestId("review-undo").click();
    expect(await scene.status("export")).toBe("review");
  } finally { await context.close(); }
});

test("a press given for one question does not answer the next", async ({ browser, request }) => {
  scene = await seedDecideScene(request, browser, ["reminder"]);
  const { context, page } = await open(browser, SIZES[2]);
  try {
    const ask = card(page, "reminder").getByTestId("review-ask");
    const first = card(page, "reminder").getByTestId("review-answers").getByRole("button").first();
    await expect(ask).toContainText("1 di 2");
    const box = (await first.boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    // The answer of another window, or of a key, brings the second question while the press is down.
    await answer(page, "reminder", "Alle 9").evaluate((el) => { (el as HTMLElement).click(); });
    await expect(ask).toContainText("2 di 2");
    // It lifts on the first answer of the second question.
    const next = (await first.boundingBox())!;
    await page.mouse.move(next.x + next.width / 2, next.y + next.height / 2);
    await page.mouse.up();
    // A whole press after it is heard, so the one before had its time.
    await card(page, "reminder").getByTestId("review-step-back").click();
    await expect(ask, "the second question was not answered").toContainText("1 di 2");
    expect(await scene.words("reminder")).toEqual([]);
  } finally { await context.close(); }
});

test("the keys answer the card that has the focus, and show on it alone", async ({ browser, request }) => {
  scene = await seedDecideScene(request, browser, ["form", "digest", "disk", "export"]);
  const { context, page } = await open(browser, SIZES[2]);
  try {
    const keys = (key: string) => card(page, key).getByTestId("answer-key").filter({ visible: true });
    await expect(keys("form")).toHaveCount(0);
    const height = async () => (await card(page, "form").boundingBox())!.height;
    const before = await height();
    // After a key, a focus is the keyboard's: the ring and the signs are drawn.
    await page.keyboard.press("Tab");
    await card(page, "form").evaluate((el) => (el as HTMLElement).focus());
    await expect(keys("form")).toHaveCount(3);
    await expect(keys("form").first()).toHaveText(/^1/);
    expect(await height(), "the signs move nothing").toBe(before);
    await expect(keys("digest")).toHaveCount(0);
    // The shared rule ignores an Enter too close to the question's appearing: it is pressed until it counts.
    await expect(async () => { await page.keyboard.press("Enter"); await expect(said(page, "form")).toContainText("Domani", { timeout: 200 }); }).toPass({ timeout: 10_000 });
    await expect.poll(() => scene.words("form")).toEqual(["Domani (consigliata)"]);

    // A number, on another card.
    await card(page, "digest").evaluate((el) => (el as HTMLElement).focus());
    await page.keyboard.press("3");
    await expect.poll(() => scene.words("digest")).toEqual(["Ogni mese"]);

    // The pointer resting on a card opens nothing over the answers of the next one: longer than the preview's own delay elsewhere.
    await card(page, "disk").hover();
    const restedAt = Date.now();
    await expect.poll(() => Date.now() - restedAt).toBeGreaterThan(1_500);
    await expect(page.getByTestId("task-session-peek")).toHaveCount(0);

    // An approval takes the held key alone. What cannot be undone takes neither as it opens: only a choice reached with the arrows.
    const mod = await page.evaluate(() => (/Mac/.test(navigator.platform) ? "Meta" : "Control"));
    for (const key of ["disk", "export"]) {
      await card(page, key).evaluate((el) => (el as HTMLElement).focus());
      await page.keyboard.press("Enter");
      await expect(said(page, key)).toHaveCount(0);
      if (key === "disk") {
        await page.keyboard.press(`${mod}+Enter`);
        await expect(said(page, key), "the recommended one is not taken by itself").toHaveCount(0);
        await page.keyboard.press("ArrowDown");
      }
      await page.keyboard.press(`${mod}+Enter`);
      await expect(said(page, key)).toContainText("Parte fra");
      await card(page, key).getByTestId("review-undo").click();
    }

    // The ignored Enter says which key does it, and words written by hand leave with a plain one.
    await card(page, "disk").evaluate((el) => (el as HTMLElement).focus());
    await page.keyboard.press("ArrowDown");
    await expect(async () => {
      await page.keyboard.press("Enter");
      await expect(page.getByTestId("app-tooltip")).toHaveText(/^(⌘|Ctrl\+)Invio per confermare$/, { timeout: 200 });
    }).toPass({ timeout: 10_000 });
    await expect(said(page, "disk")).toHaveCount(0);
    await answer(page, "disk", "Altro").click();
    const words = card(page, "disk").getByTestId("review-reply-field");
    await words.press("Enter");
    await expect(said(page, "disk"), "an empty field sends nothing").toHaveCount(0);
    await words.fill("Solo i giochi del 2019");
    await words.press("Enter");
    await expect(said(page, "disk")).toBeVisible();
    await expect.poll(() => scene.words("disk"), { timeout: 15_000 }).toEqual(["Solo i giochi del 2019"]);
    await pageNeverOpened(page);
  } finally { await context.close(); }
});

/**
 * With a field of the columns in use the board's own field is away, and it comes back where the last cards are. The press
 * on a second card's «Other» takes the focus away: the board's field must not slide under it and take its click.
 */
for (const gesture of ["tapped", "held"] as const) {
  test(`on a phone, «Other» where the board's field comes back opens its card's field: ${gesture}`, async ({ browser, request }) => {
    scene = await seedDecideScene(request, browser, ["form", "theme", "reminder", "digest"]);
    const { context, page } = await open(browser, SIZES[0]);
    try {
      const composer = page.getByTestId("board-task-composer").filter({ visible: true });
      const strip = (await composer.boundingBox())!;
      const middle = strip.y + strip.height / 2;
      await answer(page, "digest", "Altro").click();
      await expect(card(page, "digest").getByTestId("review-reply-field")).toBeFocused();
      await expect(composer, "away while a card's field is in use").toHaveCount(0);

      // The second «Other» is brought right where the board's field was.
      const other = answer(page, "theme", "Altro");
      await other.evaluate((el, y) => {
        const list = el.closest<HTMLElement>('[data-testid="kanban-column-body-review"]')!;
        const need = () => { const r = el.getBoundingClientRect(); return r.top + r.height / 2 - y; };
        list.style.scrollSnapType = "none";
        // The first cards cannot go that low by scrolling: the list is given the room above them.
        if (need() < -list.scrollTop) (list.firstElementChild as HTMLElement).style.marginTop = `${-need() - list.scrollTop + 1}px`;
        list.scrollTop += need();
      }, middle);
      const box = async () => (await other.boundingBox())!;
      await expect.poll(async () => { const b = await box(); return Math.abs(b.y + b.height / 2 - middle); }, { message: "the button is in the strip" }).toBeLessThanOrEqual(2);
      const at = await box();
      const [x, y] = [at.x + at.width / 2, at.y + at.height / 2];
      if (gesture === "tapped") await page.touchscreen.tap(x, y);
      else {
        // Longer than a delay that would only put the field's return off.
        await page.mouse.move(x, y);
        await page.mouse.down();
        const downAt = Date.now();
        await expect.poll(() => Date.now() - downAt).toBeGreaterThan(650);
        await page.mouse.up();
      }
      const field = card(page, "theme").getByTestId("review-reply-field");
      await expect(field, "the card's field opens").toBeFocused();
      await expect(composer, "the board's field stays away").toHaveCount(0);
      // Nobody writes in a card any more: the board's field is back.
      await page.keyboard.press("Escape");
      await expect(field).toHaveCount(0);
      await expect(composer).toBeVisible();
    } finally { await context.close(); }
  });
}

/** «‹ 2 of 2» ends the question, so where it falls is up to the width: with a finger the card's «…» covered it. */
test("with a finger the way back to the first question is never under the card's menu, at any width", async ({ browser, request }) => {
  scene = await seedDecideScene(request, browser, ["reminder"]);
  const { context, page } = await open(browser, SIZES[0]);
  try {
    await answer(page, "reminder", "Alle 18").click();
    const back = card(page, "reminder").getByTestId("review-step-back");
    await expect(back).toBeVisible();
    const covered: number[] = [];
    for (let width = 360; width <= 600; width += 8) {
      await page.setViewportSize({ width, height: 844 });
      const at = await back.evaluate((el) => new Promise<{ free: boolean }>((done) => requestAnimationFrame(() => requestAnimationFrame(() => {
        el.scrollIntoView({ block: "center" });
        const r = el.getBoundingClientRect();
        // Its whole face, not only the middle: the corners a finger may land on.
        const points = [[r.left + 2, r.top + r.height / 2], [r.left + r.width / 2, r.top + r.height / 2], [r.right - 2, r.top + r.height / 2]] as const;
        done({ free: points.every(([x, y]) => el.contains(document.elementFromPoint(x, y))) });
      }))));
      if (!at.free) covered.push(width);
    }
    expect(covered, "widths where something covers it").toEqual([]);
    await back.click();
    await expect(card(page, "reminder").getByTestId("review-ask")).toHaveText("A che ora parte il promemoria? 1 di 2");
  } finally { await context.close(); }
});

for (const size of [SIZES[2], SIZES[0]]) {
  test(`what is not in this column at ${size.width}: a card out of launches asks whether to go on, and one at work is a row away`, async ({ browser, request }) => {
    scene = await seedDecideScene(request, browser, ["export", "space"]);
    // The words the ceiling of the launches leaves on the card (`card-spend-cap.ts`).
    const ask = "Tetto della card: 17 tentativi, $4.32 spesi, ultima causa: rete. Non riparte da sola: rimettila in Todo per altri 8 tentativi, oppure chiudila.";
    const patched = await request.patch(`/api/boards/${scene.board.export}/tasks/${scene.ids.export}`, { data: { humanAsk: ask, humanAskClass: "decision" } });
    expect(patched.ok(), await patched.text()).toBe(true);
    const { context, page } = await open(browser, size);
    // Out of launches it does ask: nobody starts it again by itself, so it is among the person's.
    const stopped = card(page, "export", yours);
    try {
      await expect(stopped.getByTestId("review-ask")).toHaveText("Si è fermata dopo 17 tentativi: la faccio riprovare?");
      await expect(stopped).not.toContainText("$");
      await expect(stopped.getByTestId("review-answers").getByRole("button")).toHaveText(["Sì, riprova", "No, chiudila", "Altro"]);
      await expect(stopped.locator("button.bg-emerald-700"), "nobody chose for the person: none is filled").toHaveCount(0);

      const row = yours(page).getByTestId("review-elsewhere");
      await expect(row).toHaveText("Altra 1 in In Progress");
      await row.click();
      await expect(page.locator(`[data-task-card="${scene.ids.space}"]`)).toBeInViewport({ timeout: 10_000 });

      await column(page).scrollIntoViewIfNeeded();
      await stopped.getByTestId("review-answers").getByRole("button", { name: "Sì, riprova", exact: true }).click();
      await expect(stopped.getByTestId("review-said")).toContainText("Sì, riprova, torna in coda");
      await expect.poll(() => scene.status("export")).not.toBe("review");
      await pageNeverOpened(page);
    } finally { await context.close(); }
  });
}
