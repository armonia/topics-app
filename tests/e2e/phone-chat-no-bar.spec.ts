/**
 * INSIDE A CHAT THE PHONE HAS NO ROW OF BUTTONS (30/12): «from mobile it is
 * useless to show the bottom bar in a chat». The field takes its place over the
 * home indicator, and the transcript gains that height. The list, the board and
 * every other screen keep the row; what the row counted goes on the button that
 * opens the column.
 *
 * The bands of an iPhone are forced (`--sat`, `--sab`): no headless engine has them.
 *
 * @covers MOBILE-CHROME-17
 */
import { expect, test, type APIRequestContext, type Locator, type Page } from "@playwright/test";
import { hermetic } from "./fixtures/hermetic";
import { createTopic, deleteTask, deleteTopic, resetPaneStore, seedPaneStore, seedProjectInnerChats, seedProjectPane } from "./helpers/api-fixtures";
import { boardIdFor, ensureBoardProject } from "./helpers/board-project";
import { openPhoneHomeTools } from "./helpers/phone-home-tools";
import { openPhoneColumn, phoneBar } from "./helpers/phone-column";
import { sessionKeyOf } from "./helpers/attention";
import { seedMessage } from "./helpers/seed-messages";
import { noticeBar } from "./helpers/system-notice";
import { E2E_BASE, canonicalTmpRoot } from "./helpers/test-server";

hermetic(test);
test.describe.configure({ timeout: 90_000 });
test.beforeEach(() => { test.info().annotations.push({ type: "spec", description: "MOBILE-CHROME-17" }); });

const SAT = 47;
const SAB = 34;
let topicId = "";
let empty = "";

test.beforeAll(async ({ request }) => {
  topicId = (await createTopic(request, "Chat senza barra")).id;
  empty = (await createTopic(request, "Chat vuota senza barra")).id;
  const sessionKey = await sessionKeyOf(request, topicId);
  for (let i = 0; i < 24; i++) {
    await seedMessage(request, { sessionKey, role: i % 2 ? "assistant" : "user", content: `Riga ${i}. ${"Una frase lunga che va a capo da sola. ".repeat(4)}` });
  }
});
test.afterAll(async ({ request }) => {
  await request.post("/api/test/plan-usage", { data: { clear: true } });
  await resetPaneStore(request, []);
  for (const id of [topicId, empty]) await deleteTopic(request, id).catch(() => {});
});

async function bands(page: Page): Promise<void> {
  await page.addInitScript(([sat, sab]) => {
    const put = (): void => {
      if (!document.head) { requestAnimationFrame(put); return; }
      const style = document.createElement("style");
      style.textContent = `:root{--sat:${sat}px;--sab:${sab}px}`;
      document.head.appendChild(style);
    };
    put();
  }, [SAT, SAB] as const);
}

const card = (page: Page): Locator => page.getByTestId("composer-card").filter({ visible: true }).first();
const box = async (at: Locator) => {
  const b = (await at.boundingBox())!;
  return { top: Math.round(b.y), bottom: Math.round(b.y + b.height), left: b.x, right: b.x + b.width };
};
const height = (page: Page) => page.evaluate(() => window.innerHeight);

/** The chat in front, the drawer closed: as after a tap on its row. */
async function openChat(page: Page, request: APIRequestContext, id = topicId): Promise<void> {
  await resetPaneStore(request, [id]);
  // As after a tap on its row: the phone remembers where it was, and a new device starts on the list.
  await page.addInitScript(() => { if (localStorage.getItem("topics-mobile-drawer-collapsed") === null) localStorage.setItem("topics-mobile-drawer-collapsed", "1"); });
  await bands(page);
  // The app itself, not `/topic/<id>`: that address is a window of its own, which opens no other page.
  await page.goto(E2E_BASE);
  await expect(card(page)).toBeVisible({ timeout: 20_000 });
  await expect(page.locator('[data-sidebar][data-drawer="open"]')).toHaveCount(0);
}

/** The software keyboard, as iOS reports it. */
async function keyboard(page: Page, left: number | null): Promise<void> {
  await page.evaluate((h) => {
    const vv = window.visualViewport!;
    Reflect.deleteProperty(vv, "height");
    if (h !== null) Object.defineProperty(vv, "height", { configurable: true, value: h });
    vv.dispatchEvent(new Event("resize"));
  }, left);
}

/** Every place the field takes from now on, frame by frame. */
async function watchField(page: Page): Promise<() => Promise<number[]>> {
  await page.evaluate(() => {
    const seen: number[] = [];
    Object.assign(window, { __field: seen, __watch: true });
    const read = () => {
      const el = Array.from(document.querySelectorAll('[data-testid="composer-card"]')).find((e) => e.getBoundingClientRect().height > 0);
      const at = el && Math.round(el.getBoundingClientRect().bottom);
      if (at !== undefined && seen[seen.length - 1] !== at) seen.push(at);
      if ((window as unknown as { __watch: boolean }).__watch) requestAnimationFrame(read);
    };
    read();
  });
  return () => page.evaluate(() => {
    const w = window as unknown as { __watch: boolean; __field: number[] };
    w.__watch = false;
    return w.__field;
  });
}

for (const size of [{ width: 390, height: 844 }, { width: 375, height: 812 }]) {
  test.describe(`${size.width}`, () => {
    test.use({ viewport: size, hasTouch: true, isMobile: true });

    test("MOBILE-CHROME-17a: in a chat no row, and the field stands over the home indicator", async ({ page, request }) => {
      await openChat(page, request);
      await expect(phoneBar(page)).toHaveCount(0);
      expect(await height(page) - (await box(card(page))).bottom, "the field ends where the indicator's band starts").toBe(SAB);
      const list = page.getByTestId("chat-message-list");
      await expect(list).toBeVisible();
      expect((await box(list)).bottom, "the transcript runs to the glass").toBe(await height(page));
      // At its end the last row is whole above the field.
      await expect.poll(async () => {
        const last = await page.locator("[data-index]").last().boundingBox();
        return last ? last.y + last.height - (await box(card(page))).top : 999;
      }).toBeLessThanOrEqual(0);
    });

    test("MOBILE-CHROME-17b: the list has the row, the board has it, and the field never moves", async ({ page, request }) => {
      await openChat(page, request);
      const rest = (await box(card(page))).bottom;
      const stop = await watchField(page);
      await openPhoneColumn(page);
      // The row settles over the list, inside the screen.
      await expect.poll(async () => (await phoneBar(page).boundingBox())?.x).toBe(0);
      await page.getByRole("treeitem", { name: /Chat senza barra/ }).first().tap();
      await expect(phoneBar(page)).toHaveCount(0);
      await expect(page.locator('[data-sidebar][data-drawer="open"]')).toHaveCount(0);
      expect(await stop(), "behind the list and in front of it the field has one place").toEqual([rest]);

      await openPhoneColumn(page);
      await page.getByTestId("mobile-chrome-board").tap();
      await expect(page.getByTestId("kanban-board")).toBeVisible({ timeout: 20_000 });
      await expect(phoneBar(page)).toBeVisible();
    });

    test("MOBILE-CHROME-17c: the keyboard comes and goes without a step", async ({ page, request }) => {
      await openChat(page, request);
      const rest = (await box(card(page))).bottom;
      await page.getByTestId("chat-message-input").first().tap();
      const left = size.height - 336;
      let stop = await watchField(page);
      await keyboard(page, left);
      await expect.poll(async () => (await box(card(page))).bottom).toBeLessThanOrEqual(left);
      const up = await stop();
      expect(up.length, `one move up: ${up.join(", ")}`).toBeLessThanOrEqual(2);
      stop = await watchField(page);
      await keyboard(page, null);
      await expect.poll(async () => (await box(card(page))).bottom).toBe(rest);
      const down = await stop();
      expect(down.length, `one move down: ${down.join(", ")}`).toBeLessThanOrEqual(2);
      await expect(phoneBar(page)).toHaveCount(0);
    });

    test("MOBILE-CHROME-17d: a reload draws the chat as it was from the first frame", async ({ page, request }) => {
      await openChat(page, request);
      const rest = (await box(card(page))).bottom;
      await page.addInitScript(() => {
        const seen = { bar: 0, field: [] as number[] };
        Object.assign(window, { __boot: seen });
        const read = () => {
          if (document.querySelector('[data-testid="mobile-chrome-bar"]')) seen.bar++;
          const el = Array.from(document.querySelectorAll('[data-testid="composer-card"]')).find((e) => e.getBoundingClientRect().height > 0);
          const at = el && Math.round(el.getBoundingClientRect().bottom);
          if (at !== undefined && seen.field[seen.field.length - 1] !== at) seen.field.push(at);
          requestAnimationFrame(read);
        };
        requestAnimationFrame(read);
      });
      await page.reload();
      await expect(page.locator("[data-index]").first()).toBeVisible({ timeout: 20_000 });
      await expect(card(page)).toBeVisible();
      const boot = await page.evaluate(() => (window as unknown as { __boot: { bar: number; field: number[] } }).__boot);
      expect(boot.bar, "frames with the row").toBe(0);
      expect(boot.field, "places of the field").toEqual([rest]);
    });

    test("MOBILE-CHROME-17e: a notice stands over the field, on neither the text nor the keys", async ({ page, request }) => {
      await openChat(page, request);
      const rest = (await box(card(page))).bottom;
      try {
        await request.post("/api/test/plan-usage", { data: { sevenDay: { utilization: 100, resetsAtMs: Date.now() + 3 * 86_400_000 } } });
        await expect(noticeBar(page)).toBeVisible({ timeout: 20_000 });
        const notice = await box(noticeBar(page));
        const field = await box(card(page));
        expect(notice.bottom, "above the field").toBeLessThanOrEqual(field.top);
        expect(field.bottom, "which stays where it was").toBe(rest);
        await expect.poll(async () => {
          const last = await page.locator("[data-index]").last().boundingBox();
          return last ? last.y + last.height - (await box(noticeBar(page))).top : 999;
        }, { message: "the last row is whole above the notice" }).toBeLessThanOrEqual(0);
        // An empty chat has its field in the middle: the notice stays at the foot, over the indicator.
        await openChat(page, request, empty);
        await expect(noticeBar(page)).toBeVisible({ timeout: 20_000 });
        const low = await box(noticeBar(page));
        expect(low.bottom).toBeLessThanOrEqual(await height(page) - SAB);
        const middle = await box(card(page));
        expect(low.top >= middle.bottom || low.bottom <= middle.top, `notice ${JSON.stringify(low)}, field ${JSON.stringify(middle)}`).toBe(true);
      } finally {
        await request.post("/api/test/plan-usage", { data: { clear: true } });
      }
    });

    test("MOBILE-CHROME-17f: the button of the column carries the bell's number, in its name too, and only in a chat", async ({ page, request }) => {
      const boardId = boardIdFor(`${canonicalTmpRoot()}/e2e-phone-chat-no-bar`);
      await ensureBoardProject(request, boardId);
      const cards: string[] = [];
      const count = page.getByTestId("sidebar-reopen-count");
      const button = page.getByTestId("sidebar-reopen").filter({ visible: true }).first();
      try {
        await openChat(page, request);
        await expect(count).toHaveCount(0);
        for (let i = 0; i < 3; i++) {
          const made = await request.post(`${E2E_BASE}/api/boards/${boardId}/tasks`, { data: { text: `Scegli il colore ${i}`, status: "review", humanAsk: "Blu o verde?", humanAskClass: "visual" } });
          expect(made.ok(), await made.text()).toBe(true);
          cards.push(((await made.json()) as { id: string }).id);
        }
        await page.reload();
        await expect(count).toBeVisible({ timeout: 30_000 });
        // The three arrive one after the other: the number is read once they are all in.
        await expect(count).toHaveAttribute("data-notification-count", "3");
        await expect(button).toHaveAttribute("aria-label", /\b3\b/);
        const chip = await box(count);
        const title = await box(page.getByTestId("mobile-pane-title-text").first());
        expect(chip.right, "clear of the title").toBeLessThanOrEqual(title.left);
        // The bell behind the Profile door says the same, and there the row says it: the button is bare.
        await openPhoneHomeTools(page);
        await expect(page.getByTestId("profile-home-tools").getByTestId("inbox-count")).toHaveAttribute("data-notification-count", "3");
        await expect(count).toHaveCount(0);
      } finally {
        for (const id of cards) await deleteTask(request, boardId, id).catch(() => {});
      }
    });
  });
}

test.describe("inside a project", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  test("MOBILE-CHROME-17g: a chat of a project has no row either, from the first frame of a reload", async ({ page, request }) => {
    const path = `${canonicalTmpRoot()}/e2e-phone-chat-in-project`;
    const inside = (await createTopic(request, "Dentro il progetto", { projectPath: path } as never)).id;
    try {
      await seedMessage(request, { sessionKey: await sessionKeyOf(request, inside), role: "user", content: "Una domanda" });
      await seedPaneStore(request, () => ({ panes: {}, groups: {}, projects: {}, groupOrder: [], closedStack: [] }) as never);
      await seedProjectPane(request, path);
      await seedProjectInnerChats(request, path, [inside]);
      await page.addInitScript(() => localStorage.setItem("topics-mobile-drawer-collapsed", "1"));
      await bands(page);
      await page.goto(E2E_BASE);
      await expect(card(page)).toBeVisible({ timeout: 30_000 });
      await expect(phoneBar(page)).toHaveCount(0);
      expect(await height(page) - (await box(card(page))).bottom).toBe(SAB);
      await page.addInitScript(() => {
        Object.assign(window, { __bar: 0 });
        const w = window as unknown as { __bar: number };
        const read = () => { if (document.querySelector('[data-testid="mobile-chrome-bar"]')) w.__bar++; requestAnimationFrame(read); };
        requestAnimationFrame(read);
      });
      await page.reload();
      await expect(card(page)).toBeVisible({ timeout: 30_000 });
      expect(await page.evaluate(() => (window as unknown as { __bar: number }).__bar), "frames with the row").toBe(0);
    } finally {
      await deleteTopic(request, inside).catch(() => {});
    }
  });
});
