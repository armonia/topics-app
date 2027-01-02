/**
 * An answer given in the pause is not lost when the page goes. Hidden, closed or reloaded: one that can be undone
 * leaves at once and once; one that cannot never leaves by itself, and on return the question asks to confirm it.
 * The pictures of the answers, of «This cannot be undone» and of the confirmation are taken on the way.
 *
 * @covers KANBAN-REVIEW-DECIDE-01
 */
import { expect, type APIRequestContext, type Page, type TestInfo } from "@playwright/test";
import { mkdirSync, writeFileSync } from "node:fs";
import { test } from "./fixtures/layout.fixture";
import { hermetic } from "./fixtures/hermetic";
import { deleteTask, resetPaneStore } from "./helpers/api-fixtures";
import { boardIdFor, ensureBoardProject } from "./helpers/board-project";
import { canonicalTmpRoot, removeTmpDir } from "./helpers/file-project";

hermetic(test, { boardOpens: "for-you" });
test.describe.configure({ timeout: 180_000, mode: "serial" });

const UNDOABLE = { name: "Modulo di contatto", ask: "Va bene il testo «Ti rispondiamo entro domani»?", cls: "decision", yes: "Va bene", options: ["Va bene (si pubblica così com'è)", "Scrivi entro 24 ore (più preciso)"] };
const FINAL = { name: "Rami vecchi", ask: "Posso cancellare i tre rami vecchi?", cls: "irreversible", yes: "Sì, cancellali", options: ["Sì, cancellali (sono superati) (consigliata)", "No, tienili (restano dove sono)"] };

let temp = "";
let board = "";
const made: string[] = [];

async function seed(request: APIRequestContext, card: typeof UNDOABLE): Promise<string> {
  const res = await request.post(`/api/boards/${board}/tasks`, { data: { text: card.name, description: card.ask, createdBy: "agent:board" } });
  expect(res.ok(), await res.text()).toBe(true);
  const { id } = (await res.json()) as { id: string };
  made.push(id);
  const asked = await request.patch(`/api/boards/${board}/tasks/${id}`, { data: { status: "review", humanAsk: card.ask, humanAskClass: card.cls, humanAskOptions: card.options } });
  expect(asked.ok(), await asked.text()).toBe(true);
  return id;
}

/** The answers of the person that reached the server: comments of theirs that say the choice. */
async function arrived(request: APIRequestContext, id: string, said: string): Promise<number> {
  const res = await request.get(`/api/boards/${board}/tasks/${id}`);
  const { comments } = (await res.json()) as { comments: { author: string; content: string }[] };
  return comments.filter((c) => c.author === "user" && c.content.includes(said)).length;
}

test.beforeEach(async ({ request }) => {
  temp = `${canonicalTmpRoot()}/e2e-leaves-${Date.now()}`;
  const root = `${temp}/Studio/Sito vetrina`;
  mkdirSync(root, { recursive: true });
  writeFileSync(`${root}/package.json`, JSON.stringify({ name: "Sito vetrina" }));
  board = boardIdFor(root);
  await ensureBoardProject(request, board);
  await resetPaneStore(request, []);
});
test.afterEach(async ({ request }) => {
  for (const id of made.splice(0)) await deleteTask(request, board, id).catch(() => {});
  removeTmpDir(temp);
});

async function openBoard(page: Page, where: "for-you" | "columns", id: string) {
  await page.goto("/");
  await expect(async () => {
    await page.evaluate(() => window.dispatchEvent(new CustomEvent("topics:open-utility", { detail: { type: "board" } })));
    await expect(page.getByTestId("for-you-view").or(page.getByTestId("kanban-columns-row")).first()).toBeVisible({ timeout: 2_000 });
  }).toPass({ timeout: 30_000 });
  if (where === "columns") {
    if (await page.getByTestId("for-you-view").isVisible()) await page.getByTestId("board-page").getByText("Tutte le card").click();
    await expect(card(page, id)).toBeVisible({ timeout: 30_000 });
  } else {
    // The board opens where it was left: after the columns «Per te» is asked back.
    if (!(await page.getByTestId("for-you-view").isVisible())) await page.getByTestId("board-page").getByText("Per te").first().click();
    await page.locator(`[data-for-you-row="${id}"]`).getByTestId("for-you-row").click();
    await expect(page.getByTestId("for-you-request")).toHaveAttribute("data-task-id", id);
  }
}
const card = (page: Page, id: string) => page.locator(`[data-task-card="${id}"]`).filter({ visible: true }).first();
const face = (page: Page, where: "for-you" | "columns", id: string) => (where === "for-you" ? page.getByTestId("for-you-request") : card(page, id));
const choose = (page: Page, where: "for-you" | "columns", id: string, label: string) => face(page, where, id).getByRole("button", { name: new RegExp(`^${label}`) }).click();

/** What a phone does when the app goes behind, both of its events. */
const hide = (page: Page) => page.evaluate(() => {
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "hidden" });
  document.dispatchEvent(new Event("visibilitychange"));
  window.dispatchEvent(new Event("pagehide"));
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "visible" });
});

const shot = (page: Page, info: TestInfo, name: string) => page.screenshot({ path: info.outputPath(`${name}.png`) });

const WAYS = {
  hidden: async (page: Page) => { await hide(page); return page; },
  closed: async (page: Page) => { const context = page.context(); await page.close({ runBeforeUnload: true }); return context.newPage(); },
  reloaded: async (page: Page) => { await page.reload(); return page; },
} as const;

for (const [way, go] of Object.entries(WAYS)) {
  test(`«For you», ${way} in the pause: what can be undone arrives once, what cannot asks to be confirmed`, async ({ page, request }, info) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    const undoable = await seed(request, UNDOABLE);
    const final = await seed(request, FINAL);
    const aside = await seed(request, UNDOABLE);
    await openBoard(page, "for-you", undoable);
    await choose(page, "for-you", undoable, UNDOABLE.yes);
    await expect(page.getByTestId("review-undo")).toBeVisible();
    let current = await go(page);
    await expect.poll(() => arrived(request, undoable, UNDOABLE.yes), { timeout: 5_000, message: "the answer left with the page" }).toBe(1);

    await openBoard(current, "for-you", final);
    await expect(current.getByTestId("for-you-request").getByTestId("cannot-undo")).toHaveText("Non si può annullare");
    await expect(current.getByTestId("for-you-request")).toContainText("Parte 8 secondi dopo la scelta");
    await shot(current, info, `for-you-cannot-undo-1440-${way}`);
    await choose(current, "for-you", final, FINAL.yes);
    await expect(current.getByTestId("review-undo")).toBeVisible();
    current = await go(current);
    await openBoard(current, "for-you", final);
    await expect(current.getByTestId("answer-unsent")).toHaveText("La tua risposta non è partita: confermi?");
    // The request is on screen: it says so beside its answers, and the strip on the left stays out.
    await expect(current.getByTestId("for-you-unsent")).toHaveCount(0);
    await shot(current, info, `for-you-unsent-1440-${way}`);
    await openBoard(current, "for-you", aside);
    await expect(current.getByTestId("for-you-unsent"), "away from that request, it is told").toBeVisible();
    await openBoard(current, "for-you", final);
    expect(await arrived(request, final, FINAL.yes), "nothing irreversible leaves by itself").toBe(0);
    expect(await arrived(request, undoable, UNDOABLE.yes), "once").toBe(1);
    // A real confirmation sends it.
    await choose(current, "for-you", final, FINAL.yes);
    await expect.poll(() => arrived(request, final, FINAL.yes), { timeout: 20_000 }).toBe(1);
  });

  test(`the columns, ${way} in the pause: what cannot be undone stays and asks to be confirmed`, async ({ page, request }, info) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    const final = await seed(request, FINAL);
    await openBoard(page, "columns", final);
    await expect(card(page, final).getByTestId("cannot-undo")).toHaveText("Non si può annullare");
    await choose(page, "columns", final, FINAL.yes);
    await expect(card(page, final).getByTestId("review-undo")).toBeVisible();
    const current = await go(page);
    await openBoard(current, "columns", final);
    await expect(card(current, final).getByTestId("answer-unsent")).toBeVisible();
    await shot(current, info, `column-unsent-1440-${way}`);
    expect(await arrived(request, final, FINAL.yes)).toBe(0);
  });
}

test("before the choice it says how long it takes to leave, after it the count goes down, with «Stop»", async ({ page, request }, info) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const final = await seed(request, FINAL);
  await page.clock.install();
  await openBoard(page, "for-you", final);
  const open = page.getByTestId("for-you-request");
  await expect(open).toContainText("Parte 8 secondi dopo la scelta");
  await page.clock.pauseAt(new Date(Date.now() + 60_000));
  await choose(page, "for-you", final, FINAL.yes);
  await expect(page.getByTestId("review-count")).toHaveText("Parte fra 8 secondi");
  await page.clock.runFor(1_000);
  await expect(page.getByTestId("review-count")).toHaveText("Parte fra 7 secondi");
  await shot(page, info, "for-you-count-390");
  await expect(page.getByTestId("review-undo")).toHaveText("Ferma");
  await page.getByTestId("review-undo").click();
  await page.clock.runFor(10_000);
  await expect(page.getByTestId("review-count")).toHaveCount(0);
  expect(await arrived(request, final, FINAL.yes), "stopped: nothing left").toBe(0);
});

test("the answers, «This cannot be undone» and the drawer at 390 and 1440", async ({ browser, request }, info) => {
  const final = await seed(request, FINAL);
  for (const [width, height, touch] of [[390, 844, true], [1440, 900, false]] as const) {
    const context = await browser.newContext({ viewport: { width, height }, hasTouch: touch, locale: "it-IT" });
    const page = await context.newPage();
    try {
      await openBoard(page, "for-you", final);
      // The choice on its line, the explanation under it: no brackets.
      await expect(page.getByTestId("for-you-request").getByRole("button", { name: /sono superati/ })).not.toContainText("(");
      // On a phone the bottom line says it whole.
      const leaves = page.getByTestId("for-you-request").getByText(/Parte 8 secondi dopo la scelta/);
      await expect(leaves).toBeVisible();
      expect(await leaves.evaluate((el) => el.scrollWidth <= el.clientWidth + 1), "not cut").toBe(true);
      await shot(page, info, `for-you-${width}`);
      await openBoard(page, "columns", final);
      await card(page, final).scrollIntoViewIfNeeded();
      await card(page, final).screenshot({ path: info.outputPath(`column-${width}.png`) });
      await page.goto(`/task/${final}`);
      await expect(page.getByTestId("task-detail-drawer").getByTestId("cannot-undo")).toBeVisible();
      await shot(page, info, `drawer-${width}`);
    } finally { await context.close(); }
  }
});

test("what cannot be undone fills no button, the recommended one included; the same question that can does", async ({ page, request }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const final = await seed(request, FINAL);
  const open = await seed(request, { ...FINAL, name: "Rami in più", cls: "decision" });
  for (const [id, filled] of [[final, false], [open, true]] as const) {
    for (const where of ["for-you", "columns", "drawer"] as const) {
      if (where === "drawer") await page.goto(`/task/${id}`); else await openBoard(page, where, id);
      const box = where === "drawer" ? page.getByTestId("task-detail-drawer").getByTestId("task-ask-box") : face(page, where, id);
      const yes = box.getByRole("button", { name: /^Sì, cancellali/ });
      await expect(yes, `${where}: the word says whose pick it is`).toContainText("consigliata", { timeout: 30_000 });
      if (filled) await expect(yes, where).toHaveClass(/bg-emerald/); else await expect(yes, where).not.toHaveClass(/bg-emerald/);
    }
  }
});

test("a choice in the drawer waits like «For you»: nothing arrives in the pause, «Stop» holds it, one send", async ({ page, request }, info) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const final = await seed(request, FINAL);
  await page.clock.install();
  await page.goto(`/task/${final}`);
  const box = page.getByTestId("task-detail-drawer").getByTestId("task-ask-box");
  await expect(box).toContainText("Parte 8 secondi dopo la scelta", { timeout: 30_000 });
  await page.clock.pauseAt(new Date(Date.now() + 60_000));
  await box.getByRole("button", { name: /^Sì, cancellali/ }).click();
  await expect(box.getByTestId("review-count")).toHaveText("Parte fra 8 secondi");
  await page.clock.runFor(1_000);
  await expect(box.getByTestId("review-count")).toHaveText("Parte fra 7 secondi");
  expect(await arrived(request, final, FINAL.yes), "nothing in the pause").toBe(0);
  await box.getByTestId("review-undo").click();
  await page.clock.runFor(10_000);
  expect(await arrived(request, final, FINAL.yes), "stopped").toBe(0);
  // The same card stands in its column behind the drawer: one decision, one send.
  await box.getByRole("button", { name: /^Sì, cancellali/ }).click();
  await page.clock.runFor(8_500);
  await expect.poll(() => arrived(request, final, FINAL.yes), { timeout: 20_000 }).toBe(1);
  await page.clock.runFor(10_000);
  expect(await arrived(request, final, FINAL.yes), "once").toBe(1);
});

test("the drawer closed in the pause: a deletion asks to be confirmed, what can be undone leaves once", async ({ page, request }, info) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const final = await seed(request, FINAL);
  const undoable = await seed(request, UNDOABLE);
  const box = () => page.getByTestId("task-detail-drawer").getByTestId("task-ask-box");
  for (const [id, card] of [[final, FINAL], [undoable, UNDOABLE]] as const) {
    await page.goto(`/task/${id}`);
    await box().getByRole("button", { name: new RegExp(`^${card.yes}`) }).click({ timeout: 30_000 });
    await expect(box().getByTestId("review-undo")).toBeVisible();
    if (id === final) await shot(page, info, "drawer-count-390");
    await page.getByTestId("task-detail-drawer").getByTestId("task-detail-close").click();
    await expect(page.getByTestId("task-detail-drawer")).toHaveCount(0);
  }
  await expect.poll(() => arrived(request, undoable, UNDOABLE.yes), { timeout: 5_000, message: "left with the drawer" }).toBe(1);
  await page.goto(`/task/${final}`);
  await expect(box().getByTestId("answer-unsent")).toHaveText("La tua risposta non è partita: confermi?", { timeout: 30_000 });
  // Longer than the whole pause: whatever was going to leave by itself has left. The page never goes quiet enough for
  // `networkidle`, it keeps reading the board.
  const backAt = Date.now();
  await expect.poll(() => Date.now() - backAt, { timeout: 20_000 }).toBeGreaterThan(10_000);
  expect(await arrived(request, final, FINAL.yes), "nothing irreversible leaves by itself").toBe(0);
  expect(await arrived(request, undoable, UNDOABLE.yes), "once").toBe(1);
});

// The keyboard on what cannot be undone: nothing is marked when it opens, so no Enter takes the recommended answer.
for (const where of ["for-you", "columns", "drawer"] as const) {
  test(`Enter on what cannot be undone, ${where}: nothing as it opens, the pause only on a choice reached with the arrows`, async ({ page, request }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    const id = await seed(request, FINAL);
    await page.clock.install();
    if (where === "drawer") await page.goto(`/task/${id}`); else await openBoard(page, where, id);
    const box = where === "drawer" ? page.getByTestId("task-detail-drawer").getByTestId("task-ask-box") : face(page, where, id);
    await expect(box.getByRole("button", { name: /^Sì, cancellali/ })).toContainText("consigliata", { timeout: 30_000 });
    // The keys are the question's own: it holds the focus, as a person who has just reached it.
    const holder = where === "drawer" ? box.getByTestId("open-question-answer") : box;
    await holder.evaluate((el: HTMLElement) => { if (!el.hasAttribute("tabindex")) el.tabIndex = -1; el.focus(); });
    // Past the moment in which a question just drawn takes no key at all, by the page's own clock.
    await page.clock.runFor(2_000);
    const count = page.getByTestId("review-count");
    for (const key of ["Enter", "ControlOrMeta+Enter"]) {
      await page.keyboard.press(key);
      // Time for a choice to be drawn, had one been taken: an empty page right after the key proves nothing.
      await page.clock.runFor(500);
      await expect(box.getByRole("button", { name: /^Sì, cancellali/ }), `${key} as it opens leaves the choices there`).toBeVisible();
      await expect(count, `${key} as it opens`).toHaveCount(0);
    }
    await page.keyboard.press("ArrowDown");
    await expect(box.getByRole("button", { name: /^Sì, cancellali/ })).toBeFocused();
    await expect(count, "reaching a choice is not choosing it").toHaveCount(0);
    await page.keyboard.press("ControlOrMeta+Enter");
    await expect(count.first()).toHaveText(/Parte fra [78] secondi/);
    await page.getByTestId("review-undo").first().click();
    await expect(count).toHaveCount(0);
    expect(await arrived(request, id, FINAL.yes), "nothing left").toBe(0);
  });
}
