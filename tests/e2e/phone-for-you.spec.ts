/**
 * phone-for-you.spec.ts - on a phone «For you» opens on the column that has something for the person.
 *
 * A column there is a whole slide and the first is Backlog, which «For you» mostly leaves empty: three cards waited in
 * Review, three slides to the right of «nothing for you here». The row is moved once, before the first drawing, and never
 * out of the hand of who is already reading: the frames are read one by one, because a travel is over before a poll looks.
 *
 * @covers KANBAN-FOR-YOU-PHONE-01
 */
import { expect, type APIRequestContext, type Page } from "@playwright/test";
import { test } from "./fixtures/layout.fixture";
import { hermetic } from "./fixtures/hermetic";
import { deleteTask, resetPaneStore } from "./helpers/api-fixtures";
import { openSceneBoard, seedBoardScene, type BoardScene } from "./helpers/board-scene";
import { closeBoardSheet, openBoardSheet } from "./helpers/board-sheet";

hermetic(test);
test.describe.configure({ timeout: 120_000 });

const ASKING = ["form", "card", "export"] as const;
/** A write from the interface, not from a script: the card is the person's. */
const AS_PERSON = { "X-Topics-Action-Origin": "interface" };
let scene: BoardScene;
const mine: string[] = [];

test.beforeAll(async ({ request }) => { scene = await seedBoardScene(request, "phone-for-you"); });
test.afterAll(async ({ request }) => { await scene.dispose(request); });
test.beforeEach(async ({ request }) => {
  test.info().annotations.push({ type: "spec", description: "KANBAN-FOR-YOU-PHONE-01" });
  await resetPaneStore(request, []);
  await move(request, ASKING, "review");
});
test.afterEach(async ({ request }) => {
  for (const id of mine.splice(0)) await deleteTask(request, scene.board.form!, id);
});

/** The scene's cards that ask, in Review or out of the person's sight (an agent's card in Backlog is not theirs). */
async function move(request: APIRequestContext, keys: readonly string[], status: string) {
  for (const key of keys) {
    const res = await request.patch(`/api/boards/${scene.board[key]}/tasks/${scene.ids[key]}`, { data: { status } });
    expect(res.ok(), `${key} to ${status}: ${res.status()}`).toBe(true);
  }
}
async function addMine(request: APIRequestContext, text: string, status: string) {
  // No card is born done: it goes there after.
  const res = await request.post(`/api/boards/${scene.board.form}/tasks`, { data: { text, status: status === "done" ? "todo" : status }, headers: AS_PERSON });
  expect(res.ok(), `POST ${text}: ${res.status()}`).toBe(true);
  const { id } = (await res.json()) as { id: string };
  mine.push(id);
  if (status !== "done") return;
  const closed = await request.patch(`/api/boards/${scene.board.form}/tasks/${id}`, { data: { status }, headers: AS_PERSON });
  expect(closed.ok(), `${text} to done: ${closed.status()}`).toBe(true);
}

/** Every frame the row is drawn in, from the first: the column in front, and how far it stands from its place. */
async function watchFrames(page: Page) {
  await page.addInitScript(() => {
    const seen: { front: string; off: number }[] = [];
    (window as unknown as { __slides: typeof seen }).__slides = seen;
    const painted = new MessageChannel();
    painted.port1.onmessage = () => {
      const row = document.querySelector<HTMLElement>('[data-testid="kanban-columns-row"]');
      const edge = row?.getBoundingClientRect();
      if (row && edge && edge.width > 0) {
        const near = [...row.children].map((c) => ({ front: (c as HTMLElement).dataset.testid ?? "", off: Math.round(c.getBoundingClientRect().left - edge.left) }))
          .sort((a, b) => Math.abs(a.off) - Math.abs(b.off))[0];
        if (near) seen.push(near);
      }
      requestAnimationFrame(() => painted.port2.postMessage(0));
    };
    requestAnimationFrame(() => painted.port2.postMessage(0));
  });
}
/** The columns in front since the last call, each once per stay, and the frames caught between two of them. */
const frames = (page: Page) => page.evaluate(() => {
  const all = (window as unknown as { __slides: { front: string; off: number }[] }).__slides.splice(0);
  return { count: all.length, fronts: all.map((f) => f.front.replace("kanban-column-", "")).filter((f, i, a) => f !== a[i - 1]), travelling: all.filter((f) => Math.abs(f.off) > 12).length };
});
const front = (page: Page) => page.getByTestId("kanban-columns-row").evaluate((row) => {
  const edge = row.getBoundingClientRect().left;
  const at = [...row.children].sort((a, b) => Math.abs(a.getBoundingClientRect().left - edge) - Math.abs(b.getBoundingClientRect().left - edge))[0] as HTMLElement;
  return at.dataset.testid?.replace("kanban-column-", "") ?? "";
});
/** The person swipes: a finger on the row, then the row where the finger leaves it. */
async function swipeTo(page: Page, status: string) {
  const row = page.getByTestId("kanban-columns-row");
  await row.dispatchEvent("pointerdown", { bubbles: true, pointerType: "touch" });
  await row.evaluate((el, s) => {
    const slide = el.querySelector(`[data-testid="kanban-column-${s}"]`)!;
    el.scrollBy({ left: slide.getBoundingClientRect().left - el.getBoundingClientRect().left - 8, behavior: "instant" });
  }, status);
  await expect.poll(() => front(page)).toBe(status);
}
/** What is on the server is on screen, and two frames have passed since. */
async function drawn(page: Page, text: string) {
  await expect(page.getByTestId("kanban-columns-row").getByText(text)).toHaveCount(1);
  await page.evaluate(() => new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r()))));
}

for (const size of [{ width: 390, height: 844 }, { width: 375, height: 667 }]) {
  test.describe(`at ${size.width}`, () => {
    test.use({ viewport: size, hasTouch: true, isMobile: true });

    test("the board opens on Review, there from the first frame", async ({ page }) => {
      await watchFrames(page);
      await openSceneBoard(page, "forYou");
      await expect(page.locator(`[data-task-card="${scene.ids.form}"]`)).toBeInViewport();
      await drawn(page, "Esportare gli ordini del mese");
      const seen = await frames(page);
      expect(seen.count).toBeGreaterThan(0);
      expect(seen.fronts, "one column in front, from the first frame").toEqual(["review"]);
      expect(seen.travelling, "no frame between two columns").toBe(0);
    });

    test("picking «For you» from «All» lands there too, in one frame", async ({ page }) => {
      await watchFrames(page);
      await openSceneBoard(page, "all");
      await expect.poll(() => front(page)).toBe("backlog");
      await swipeTo(page, "todo");
      await openBoardSheet(page);
      await frames(page);
      await page.getByTestId("board-preset-mine").tap();
      await expect.poll(() => front(page)).toBe("review");
      await closeBoardSheet(page);
      const seen = await frames(page);
      expect(seen.fronts.at(-1)).toBe("review");
      expect(seen.fronts.filter((f) => f !== "todo" && f !== "review"), "no column in between").toEqual([]);
      expect(seen.travelling).toBe(0);
    });

    test("nothing in Review: the last column with a card, and Done after the others", async ({ page, request }) => {
      await move(request, ASKING, "backlog");
      await addMine(request, "Scrivere al fornitore delle foto", "todo");
      await addMine(request, "Scegliere il colore dei bottoni", "backlog");
      await addMine(request, "Rinnovare il dominio", "done");
      await openSceneBoard(page, "forYou", { "topics.board.showDone": "true" });
      await drawn(page, "Rinnovare il dominio");
      expect(await front(page)).toBe("todo");
    });

    test("empty everywhere it stays; the first card to come moves it once, and a card after that does not", async ({ page, request }) => {
      await move(request, ASKING, "backlog");
      await openSceneBoard(page, "forYou");
      await expect(page.getByTestId("kanban-column-backlog")).toBeInViewport();
      expect(await front(page)).toBe("backlog");
      await addMine(request, "Scrivere al fornitore delle foto", "todo");
      await drawn(page, "Scrivere al fornitore delle foto");
      await expect.poll(() => front(page), { message: "nobody touched the screen: it moves" }).toBe("todo");
      await move(request, ["form"], "review");
      await drawn(page, "Modulo di contatto: messaggio di conferma");
      expect(await front(page), "it moved once already").toBe("todo");
    });

    test("not out of the person's hand: touched while empty, it stays when a card comes", async ({ page, request }) => {
      await move(request, ASKING, "backlog");
      await openSceneBoard(page, "forYou");
      await expect(page.getByTestId("kanban-column-backlog")).toBeInViewport();
      await swipeTo(page, "in_progress");
      await move(request, ["form"], "review");
      await drawn(page, "Modulo di contatto: messaggio di conferma");
      expect(await front(page)).toBe("in_progress");
    });

    test("a board one comes back to is on the column it was left on", async ({ page }) => {
      await openSceneBoard(page, "forYou");
      await expect.poll(() => front(page)).toBe("review");
      await swipeTo(page, "todo");
      await page.evaluate(() => window.dispatchEvent(new CustomEvent("topics:open-utility", { detail: { type: "agents" } })));
      await expect(page.getByTestId("kanban-columns-row")).toBeHidden();
      await page.evaluate(() => window.dispatchEvent(new CustomEvent("topics:open-utility", { detail: { type: "board" } })));
      await expect(page.getByTestId("kanban-columns-row")).toBeVisible();
      await expect.poll(() => front(page)).toBe("todo");
      await page.evaluate(() => new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r()))));
      expect(await front(page)).toBe("todo");
    });
  });
}

test.describe("wider than a phone", () => {
  test.use({ viewport: { width: 834, height: 1194 }, hasTouch: true, isMobile: true });
  test("the row is not moved: the empty columns fold there", async ({ page }) => {
    await openSceneBoard(page, "forYou");
    await expect(page.locator(`[data-task-card="${scene.ids.form}"]`)).toBeInViewport();
    expect(await page.getByTestId("kanban-columns-row").evaluate((el) => el.scrollLeft)).toBe(0);
  });
});
