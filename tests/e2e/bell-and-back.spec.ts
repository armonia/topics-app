/**
 * EVERY ENTRY LEADS WHERE IT SAYS: the bell, its History, a link opened on the
 * phone, and «back» on a board with a card open.
 *
 * - A link to a chat, a project or a file closes the phone's column, once: the
 *   repeats of the boot leave it where the finger put it.
 * - With no chat stopped, the phone's fourth door opens the bell: it has the
 *   bell's name and the bell's number.
 * - The main button of every bell row ends on one line; the others come out on
 *   its left, under the pointer, and push nothing.
 * - History: the fact is the title of a system row, «Sistema» is who said it,
 *   and every time follows one rule, minutes under an hour and then the clock.
 * - A card open on the board is a place: back closes it.
 *
 * The hub is a fake (helpers/fake-hub.ts); the names are placeholders.
 *
 * @covers HUBBR-06, HUBBR-07, MOBILE-CHROME-11, MOBILE-CHROME-18, NAV-TRAIL-01, CHAT-WAIT-04
 */
import { expect, test, type APIRequestContext, type Browser, type Page } from "@playwright/test";
import { mkdirSync, writeFileSync } from "node:fs";
import { hermetic } from "./fixtures/hermetic";
import { createTopic, deleteTask, deleteTopic, resetPaneStore, resetProjectPanes } from "./helpers/api-fixtures";
import { boardIdFor, ensureBoardProject } from "./helpers/board-project";
import { startFakeHub, type FakeHub } from "./helpers/fake-hub";
import { removeTmpDir } from "./helpers/file-project";
import { openPhoneColumn, phoneBar } from "./helpers/phone-column";
import { inboxBell } from "./helpers/phone-home-tools";
import { E2E_BASE, canonicalTmpRoot } from "./helpers/test-server";
import { buildTabPath, type TabTarget } from "../../shared/tab-link";

hermetic(test);
test.describe.configure({ timeout: 90_000 });

const PHONE = { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true };
const DESKTOP = { viewport: { width: 1440, height: 900 } };
const SIZES = [["1440", DESKTOP], ["390", PHONE]] as const;
const ROOT = `${canonicalTmpRoot()}/e2e-bell-and-back-${Date.now().toString(36)}`;
const PROJECT = `${ROOT}/acme-web`;
const BOARD = boardIdFor(PROJECT);
const MIN = 60_000;

const link = (target: TabTarget): string => buildTabPath(target)!;

let chats: string[] = [];
let cards: string[] = [];

/** A window of its own, so one file proves the two sizes on whatever engine runs it. */
async function open(browser: Browser, size: typeof PHONE | typeof DESKTOP, path = "/", column?: "open" | "closed"): Promise<Page> {
  const context = await browser.newContext({ ...size, baseURL: E2E_BASE, locale: "it-IT", colorScheme: "dark" });
  if (column) await context.addInitScript((v) => { if (!sessionStorage.getItem("seeded")) { localStorage.setItem("topics-mobile-drawer-collapsed", v); sessionStorage.setItem("seeded", "1"); } }, column === "open" ? "0" : "1");
  const page = await context.newPage();
  await page.goto(path);
  await expect(page.locator('[aria-label="Topics sidebar"]')).toBeAttached({ timeout: 20_000 });
  return page;
}
const close = (page: Page) => page.context().close();

async function card(request: APIRequestContext, text: string, status = "backlog"): Promise<string> {
  const res = await request.post(`${E2E_BASE}/api/boards/${BOARD}/tasks`, { data: { text, status } });
  expect(res.ok(), await res.text()).toBe(true);
  const { id } = (await res.json()) as { id: string };
  cards.push(id);
  if (status === "review") {
    const asks = await request.patch(`${E2E_BASE}/api/boards/${BOARD}/tasks/${id}`, { data: { human_ask: `${text}?`, human_ask_class: "decision" } });
    expect(asks.ok(), await asks.text()).toBe(true);
  }
  return id;
}

test.beforeAll(async ({ request }) => {
  mkdirSync(PROJECT, { recursive: true });
  writeFileSync(`${PROJECT}/NOTE.md`, "# Note\n");
  await ensureBoardProject(request, BOARD);
});
test.beforeEach(async ({ request }) => {
  chats = [];
  for (const name of ["Rifinire la landing", "Preventivo del sito"]) chats.push((await createTopic(request, name)).id);
  await resetPaneStore(request, [chats[0]!]);
});
test.afterEach(async ({ request }) => {
  for (const id of cards.splice(0)) await deleteTask(request, BOARD, id);
  await resetPaneStore(request, []);
  await resetProjectPanes(request, PROJECT);
  for (const id of chats) await deleteTopic(request, id).catch(() => {});
});
test.afterAll(() => removeTmpDir(ROOT));

const drawerOpen = (page: Page) => page.locator('[data-sidebar][data-drawer="open"]');
const title = (page: Page) => page.getByTestId("phone-title-row").locator("visible=true");

test.describe("a link on the phone shows its thing", () => {
  const cases: [string, () => string, RegExp][] = [
    ["a chat", () => link({ kind: "chat", key: chats[1]! }), /Preventivo del sito/],
    ["a chat, from a notification", () => `/topic/${chats[1]!}`, /Preventivo del sito/],
    ["a project", () => link({ kind: "project", key: PROJECT }), /acme-web/i],
    ["a file", () => link({ kind: "file", key: `${PROJECT}/NOTE.md`, projectPath: PROJECT }), /NOTE\.md/],
  ];
  for (const [what, path, name] of cases) {
    test(`${what}, with the column left open`, async ({ browser }) => {
      const page = await open(browser, PHONE, path(), "open");
      try {
        await expect(title(page)).toContainText(name, { timeout: 20_000 });
        await expect(drawerOpen(page)).toHaveCount(0);
      } finally { await close(page); }
    });
  }

  test("on a device that never opened the app", async ({ browser, request }) => {
    await resetPaneStore(request, []);
    const page = await open(browser, PHONE, link({ kind: "chat", key: chats[1]! }));
    try {
      await expect(title(page)).toContainText("Preventivo del sito", { timeout: 20_000 });
      await expect(drawerOpen(page)).toHaveCount(0);
    } finally { await close(page); }
  });

  test("once: opened again by hand, the column stays while the boot repeats the link", async ({ browser, request }) => {
    const page = await open(browser, PHONE, `/topic/${chats[1]!}`, "open");
    try {
      await expect(drawerOpen(page)).toHaveCount(0, { timeout: 20_000 });
      await openPhoneColumn(page);
      // A wave from the server is what makes the boot repeat the link, 400ms after it goes quiet.
      await resetPaneStore(request, [chats[1]!, chats[0]!]);
      const stayed = await page.evaluate(() => new Promise<boolean>((done) => {
        const start = performance.now();
        const look = () => {
          if (!document.querySelector('[data-sidebar][data-drawer="open"]')) done(false);
          else if (performance.now() - start > 2_000) done(true);
          else requestAnimationFrame(look);
        };
        look();
      }));
      expect(stayed).toBe(true);
    } finally { await close(page); }
  });

  test("on the desktop the column is not in the way, and stays", async ({ browser }) => {
    const page = await open(browser, DESKTOP, link({ kind: "chat", key: chats[1]! }));
    try {
      await expect(page.getByTestId(`pane-tab-${chats[1]!}`)).toHaveAttribute("data-active", "true", { timeout: 20_000 });
      await expect(page.locator('[aria-label="Topics sidebar"]')).toBeInViewport();
    } finally { await close(page); }
  });
});

test("the phone's door to the bell has the bell's name and number", async ({ browser, request }) => {
  for (const text of ["Rivedere i testi della home", "Approvare il nuovo listino"]) await card(request, text, "review");
  await resetPaneStore(request, []);
  const page = await open(browser, PHONE);
  try {
    await expect(phoneBar(page)).toBeVisible({ timeout: 20_000 });
    const door = page.getByTestId("mobile-chrome-waiting");
    const bell = door.locator("[data-notification-count]");
    // Cards of other specs may wait too: the contract is ONE number, not this one.
    await expect.poll(async () => Number(await bell.getAttribute("data-notification-count").catch(() => 0)), { timeout: 20_000 }).toBeGreaterThanOrEqual(2);
    const n = (await bell.getAttribute("data-notification-count"))!;
    await expect(door).toContainText("Da guardare");
    // Said once: the profile beside it is a face and nothing more.
    await expect(page.getByTestId("mobile-chrome-profile").locator("[data-notification-count]")).toHaveCount(0);
    await expect(door).toHaveAccessibleName(`Da guardare: ${n}`);
    await door.tap();
    const panel = page.getByTestId("inbox-panel");
    await expect(panel).toBeVisible();
    await expect(panel.getByTestId("inbox-now-count")).toHaveText(n);
  } finally { await close(page); }
});

test.describe("the bell with a hub", () => {
  let hub: FakeHub | null = null;
  test.beforeAll(async ({ request }) => {
    hub = await startFakeHub();
    hub.activity = [{ type: "auto-switch", ts: Date.now() - 38 * MIN, from: "prof-a", to: "prof-b", reason: "429" }];
    await expect.poll(async () => {
      const snap = (await (await request.get(`${E2E_BASE}/api/hub-live`)).json()) as Record<string, { data?: { items?: unknown[] } }>;
      return snap.attesa?.data?.items?.length ?? 0;
    }, { timeout: 30_000 }).toBeGreaterThan(0);
  });
  test.afterAll(async () => { await hub?.close(); });

  for (const [name, size] of SIZES) {
    test(`the main buttons end on one line, at ${name}`, async ({ browser, request }) => {
      // The fake hub asks three things: with two cards the five rows on top are full.
      for (const text of ["Rivedere i testi della home", "Approvare il nuovo listino"]) await card(request, text, "review");
      const page = await open(browser, size);
      try {
        await (await inboxBell(page)).click();
        const rows = page.getByTestId("inbox-panel").getByTestId("inbox-waiting").locator("li");
        await expect(rows).toHaveCount(5, { timeout: 20_000 });
        // The menu's own button stays in sight after them, one a row: it is not one of the row's actions.
        await expect(rows.getByTestId("bell-row-more")).toHaveCount(5);
        const read = () => rows.evaluateAll((els) => els.map((el) => {
          const seen = [...el.querySelectorAll("button, a")].filter((b) => !b.hasAttribute("data-inbox-row") && b.getAttribute("data-testid") !== "bell-row-more" && b.getBoundingClientRect().width > 0);
          return { buttons: seen.length, right: Math.round(seen.at(-1)!.getBoundingClientRect().right), left: Math.round(seen.at(-1)!.getBoundingClientRect().left) };
        }));
        const rest = await read();
        expect(rest.map((r) => r.buttons), "one button a row at rest").toEqual(rest.map(() => 1));
        expect(new Set(rest.map((r) => r.right)).size, JSON.stringify(rest)).toBe(1);
        const price = rows.filter({ hasText: "Passare studio-x al piano Launch" }).getByTestId("bell-why");
        await expect(price).toHaveText("19 EUR al mese");
        // It used to be cut to its first digit. Not «whole»: the fallback font of a test machine is wider than the app's.
        expect(await price.evaluate((el) => el.clientWidth / el.scrollWidth), "the price is read").toBeGreaterThan(0.6);
        if (size === PHONE) return;
        // The pointer on a row brings the others out on the left, and the main one does not move from under it.
        const i = await rows.evaluateAll((els) => els.findIndex((el) => el.querySelector('[data-testid="bell-open"]') && el.querySelector('[data-testid="bell-done"]')));
        await rows.nth(i).hover();
        await expect(rows.nth(i).getByTestId("bell-done")).toBeVisible();
        const under = (await read())[i]!;
        expect(under.buttons).toBeGreaterThan(1);
        expect([under.left, under.right]).toEqual([rest[i]!.left, rest[i]!.right]);
        await expect(rows.nth(i).locator('button:not([data-testid="bell-row-more"]):visible, a:visible').last()).toHaveAttribute("data-testid", "bell-open");
      } finally { await close(page); }
    });

    test(`History says the fact first, and its times in one way, at ${name}`, async ({ browser, request }) => {
      const fact = `Backup fermo da due giorni ${name}`;
      expect((await request.post(`${E2E_BASE}/api/notifications`, { data: { kind: "system", title: fact, dedupeKey: `bell-and-back-${name}-${Date.now()}` } })).ok()).toBe(true);
      const page = await open(browser, size);
      try {
        await (await inboxBell(page)).click();
        await page.getByTestId("inbox-tab-history").click();
        const history = page.getByTestId("inbox-history");
        const row = history.getByTestId("inbox-history-row").filter({ hasText: fact });
        await expect(row).toBeVisible({ timeout: 20_000 });
        const lines = (await row.innerText()).split("\n").map((l) => l.trim()).filter(Boolean);
        expect(lines[0]).toBe(fact);
        expect(lines[1]).toBe("Sistema");
        // The proxy's switch, 38 minutes old, beside rows of the log and of the diary.
        await expect(history.getByTestId("bell-proxy-row").getByTestId("bell-time")).toHaveText(/^(3[89]|4\d) min$/);
        await expect(history.getByTestId("bell-diary-row").first()).toBeVisible();
        const times = await history.locator("section").evaluateAll((days) => days.flatMap((d) => [...d.querySelectorAll('[data-testid="bell-time"]')].map((t) => t.textContent!)));
        for (const time of times) expect(time).toMatch(/^(adesso|[1-5]?\d min|\d{2}:\d{2})$/);
        expect(times.some((t) => /:/.test(t)), "a row older than an hour reads the clock").toBe(true);
      } finally { await close(page); }
    });
  }
});

test.describe("back, with a card open on the board", () => {
  const detail = (page: Page) => page.getByTestId("task-detail-drawer");
  const back = (page: Page) => page.getByTestId("nav-back").locator("visible=true").first();
  const forward = (page: Page) => page.getByTestId("nav-forward").locator("visible=true").first();
  const board = (page: Page) => page.evaluate(() => window.dispatchEvent(new CustomEvent("topics:open-utility", { detail: { type: "board" } })));

  /** Chosen from its row: a chat only drawn at the start is not a place one went to. */
  const enter = async (page: Page) => {
    await page.getByRole("treeitem", { name: /Rifinire la landing/ }).first().click();
    await expect(page.locator('[data-testid="chat-input-area"]').locator("visible=true")).toBeVisible({ timeout: 20_000 });
  };

  for (const [name, size] of SIZES) {
    test(`it closes the card, then leaves the board, at ${name}`, async ({ browser, request }) => {
      const id = await card(request, "Rivedere i testi della home");
      await resetPaneStore(request, [chats[0]!]);
      const page = await open(browser, size, "/", "open");
      const inChat = page.locator('[data-testid="chat-input-area"]').locator("visible=true");
      try {
        await enter(page);
        await board(page);
        const target = page.locator(`[data-task-card="${id}"]`).first();
        await expect(target).toBeVisible({ timeout: 20_000 });
        await target.getByText("Rivedere i testi della home").click();
        await expect(detail(page)).toBeVisible({ timeout: 15_000 });

        await back(page).click();
        await expect(detail(page), "the card is closed").toHaveCount(0);
        await expect(target, "and one is still on the board").toBeVisible();
        if (size === DESKTOP) {
          await forward(page).click();
          await expect(detail(page), "forward opens it again").toBeVisible();
          await back(page).click();
          await expect(detail(page)).toHaveCount(0);
        }
        await back(page).click();
        await expect(inChat).toBeVisible();
        // Back to the board: the card closed is closed.
        await board(page);
        await expect(target).toBeVisible();
        await expect(detail(page)).toHaveCount(0);
      } finally { await close(page); }
    });
  }

  test("a card closed by hand is not opened again by back, and a card a link opened goes back to the link", async ({ browser, request }) => {
    const id = await card(request, "Approvare il nuovo listino");
    await resetPaneStore(request, [chats[0]!]);
    const page = await open(browser, DESKTOP);
    const inChat = page.locator('[data-testid="chat-input-area"]').locator("visible=true");
    try {
      await enter(page);
      // What a card's link in a chat, a bell row and a notification all do.
      await page.evaluate((taskId) => window.dispatchEvent(new CustomEvent("topics:tray-open-task", { detail: { taskId } })), id);
      await expect(detail(page)).toBeVisible({ timeout: 20_000 });
      await back(page).click();
      await expect(inChat, "one step, to the chat").toBeVisible();
      await forward(page).click();
      await expect(detail(page)).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(detail(page)).toHaveCount(0);
      await back(page).click();
      await expect(inChat).toBeVisible();
      await expect(detail(page)).toHaveCount(0);
    } finally { await close(page); }
  });
});
