/**
 * mail-wait.spec.ts - the wait for a mail is visible (rule P6, bar E3 of the mail-for-agents change).
 *
 * A card or a chat that waits for a mail shows a banner: who it waits for, on which mailbox, since when,
 * until when. the cancel button withdraws the wait. The bell panel (the "now" tab) lists every open wait, and says it
 * when a wait cannot be answered: no mailbox, last read failed, expired.
 *
 * The e2e server has no real mailbox, so the two reads of the screens are answered here: GET
 * /api/mail-waits (filtered by owner like the server does) and DELETE /api/mail-waits/:id (takes the wait
 * out of the fake list). Cards and chats are real. The video is the proof of the behaviour (`video: "on"`),
 * axe the proof of the accessibility, the photos at 375, 768 and 1440 px the proof the eye judges.
 */
import { openOther } from "./helpers/bell-panel";
import { inboxBell } from "./helpers/phone-home-tools";
import { test } from "./fixtures/layout.fixture";
import { projectRow } from "./helpers/project-row";
import { expect, type Locator, type Page } from "@playwright/test";
import { createTopic, deleteTask, deleteTopic, resetPaneStore, resetProjectPanes, seedProjectPane } from "./helpers/api-fixtures";
import { sessionKeyOf } from "./helpers/attention";
import { goToApp } from "./helpers";
import { mkdirSync, writeFileSync } from "fs";
import { homedir } from "os";
import { resolve } from "path";
import { canonicalTmpDir, removeTmpDir } from "./helpers/file-project";
import { E2E_BASE } from "./helpers/test-server";
import { openChatWork, WORK_LINE } from "./helpers/chat-work";
import { hermetic } from "./fixtures/hermetic";
import { projectIdForPath as boardIdForPath } from "../../shared/board";
import { openAddMenuItem } from "./helpers/add-menu";
import { videoIfAllowed } from "./helpers/recording";

hermetic(test);
test.use({ video: videoIfAllowed("on") });

const BASE = E2E_BASE;
const PROJECT_PATH = canonicalTmpDir("e2e-mail-wait");
const PROJECT_ID = boardIdForPath(PROJECT_PATH);
const SHOTS = `${homedir()}/.topics/media/mail-wait`;
// `__dirname`, not `import.meta.url`: Playwright transpiles the specs to CJS.
const AXE_PATH = resolve(__dirname, "../../node_modules/axe-core/axe.min.js");

const FROM = "fatture@example.com";
const MAILBOX = "posta@example.com";
const CARD_TEXT = "Aspetta la fattura del fornitore prima di chiudere il mese";

/** The wait as the client reads it from the server (`MailWaitView`). */
interface FakeWait {
  id: string;
  ownerKind: "card" | "chat";
  ownerId: string;
  mailbox: string;
  from: string;
  subjectContains: string | null;
  since: string;
  expiresAt: string;
  status: "open" | "matched" | "expired" | "cancelled";
  health: "ok" | "noMailbox" | "lastReadFailed" | "expired";
  error: string | null;
  failures: number;
}

const HOUR = 3_600_000;

function makeWait(id: string, ownerKind: "card" | "chat", ownerId: string, extra: Partial<FakeWait> = {}): FakeWait {
  return {
    id, ownerKind, ownerId, mailbox: MAILBOX, from: FROM, subjectContains: null,
    since: new Date(Date.now() - 2 * HOUR).toISOString(),
    expiresAt: new Date(Date.now() + 70 * HOUR).toISOString(),
    status: "open", health: "ok", error: null, failures: 0,
    ...extra,
  };
}

/**
 * Answers the two routes of the waits from `state.waits`. Registered before the page loads, so the very
 * first read already goes through it. `deleted` records the ids the page asked to withdraw.
 */
async function fakeMailWaits(page: Page, state: { waits: FakeWait[] }): Promise<{ deleted: string[] }> {
  const deleted: string[] = [];
  await page.route("**/api/mail-waits*", async (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    const params = new URL(route.request().url()).searchParams;
    const kind = params.get("owner_kind");
    const id = params.get("owner_id");
    const waits = kind && id ? state.waits.filter((w) => w.ownerKind === kind && w.ownerId === id) : state.waits;
    await route.fulfill({ json: { waits } });
  });
  await page.route("**/api/mail-waits/*", async (route) => {
    if (route.request().method() !== "DELETE") return route.fallback();
    const waitId = decodeURIComponent(new URL(route.request().url()).pathname.split("/").pop() ?? "");
    deleted.push(waitId);
    state.waits = state.waits.filter((w) => w.id !== waitId);
    await route.fulfill({ json: { waitId, cancelled: true } });
  });
  return { deleted };
}

interface AxeViolation { id: string; impact: string | null; nodes: Array<{ target: string[] }> }

/** Axe on one subtree; only serious and critical count, the others are advice. */
async function blockingViolations(page: Page, scope: string): Promise<string[]> {
  await page.addScriptTag({ path: AXE_PATH });
  const violations = await page.evaluate(async (sel) => {
    const axe = (window as unknown as { axe: { run: (ctx: unknown, o: unknown) => Promise<{ violations: AxeViolation[] }> } }).axe;
    const res = await axe.run({ include: [[sel]] }, { resultTypes: ["violations"], rules: { "color-contrast": { enabled: true } } });
    return res.violations.map((v) => ({ id: v.id, impact: v.impact, nodes: v.nodes.slice(0, 5).map((n) => ({ target: n.target })) }));
  }, scope);
  return violations
    .filter((v) => v.impact === "serious" || v.impact === "critical")
    .map((v) => `${v.id} (${v.impact}): ${v.nodes.map((n) => n.target.join(" ")).join(" | ")}`);
}

async function expectNoBlockingViolations(page: Page, scope: string): Promise<void> {
  expect(await blockingViolations(page, scope), `axe: violations serious/critical in ${scope}`).toEqual([]);
}

/** The banner's text says who, where, since when and until when. */
async function expectWaitText(row: Locator): Promise<void> {
  await expect(row.getByTestId("mail-wait-text")).toHaveText(
    new RegExp(`^(Card|Chat)?Aspetta una mail da ${FROM} su ${MAILBOX}, da .+, scade .+`),
  );
}

async function openProjectBoard(page: Page) {
  const projectsSection = page.getByRole("button", { name: /sezione Progetti/ });
  if ((await projectsSection.count()) > 0 && (await projectsSection.getAttribute("aria-expanded")) === "false") await projectsSection.click();
  const btn = projectRow(page, /e2e-mail-wait/);
  await expect(btn).toBeVisible({ timeout: 10000 });
  await btn.click();
  await expect(page.getByTestId("project-window")).toBeVisible({ timeout: 10000 });
  const item = await openAddMenuItem(page);
  await item.click();
  await expect(page.getByTestId("kanban-board")).toBeVisible({ timeout: 10000 });
}

async function openCardDrawer(page: Page): Promise<Locator> {
  await openProjectBoard(page);
  await page.getByText(CARD_TEXT).first().click();
  const drawer = page.getByTestId("task-detail-drawer");
  await expect(drawer).toBeVisible({ timeout: 10000 });
  return drawer;
}

async function openBellPanel(page: Page): Promise<Locator> {
  await (await inboxBell(page)).click();
  await expect(page.getByTestId("inbox-tab-now")).toHaveAttribute("aria-selected", "true");
  await openOther(page, "waits");
  const list = page.getByTestId("inbox-panel").getByTestId("mail-waits-list");
  await expect(list).toBeVisible({ timeout: 10000 });
  return list;
}

const createdTasks: string[] = [];
const topicIds: string[] = [];

test.describe("Attesa di una mail: si vede (P6)", () => {
  test.describe.configure({ timeout: 180_000 });
  let cardId = "";
  let chatId = "";
  let chatKey = "";

  test.beforeAll(async ({ request }) => {
    mkdirSync(PROJECT_PATH, { recursive: true });
    mkdirSync(SHOTS, { recursive: true });
    writeFileSync(`${PROJECT_PATH}/package.json`, JSON.stringify({ name: "e2e-mail-wait" }, null, 2));
    const project = await createTopic(request, "E2E-Mail-Wait", { projectPath: PROJECT_PATH });
    const chat = await createTopic(request, "Chat in attesa di una mail", { provider: "topics" });
    topicIds.push(project.id, chat.id);
    chatId = chat.id;
    chatKey = await sessionKeyOf(request, chatId);
    const res = await request.post(`${BASE}/api/boards/${PROJECT_ID}/tasks`, {
      data: {
        text: CARD_TEXT, description: "Contesto abbastanza lungo da bastare per finire da sola, con la prova scritta sotto.",
        bar: "bun test", source: "jarvis-channels", status: "todo",
      },
      headers: { "X-Topics-Agent": "jarvis" },
    });
    expect(res.ok()).toBe(true);
    cardId = ((await res.json()) as { id: string }).id;
    createdTasks.push(`${PROJECT_ID}:${cardId}`);
  });

  test.afterAll(async ({ request }) => {
    for (const key of [...createdTasks].reverse()) {
      const [pid, tid] = key.split(":");
      await deleteTask(request, pid!, tid!);
    }
    for (const id of topicIds) await deleteTopic(request, id);
    removeTmpDir(PROJECT_PATH);
  });

  async function seedBoard(page: Page) {
    await resetPaneStore(page.request, []);
    await resetProjectPanes(page.request, PROJECT_PATH);
    await seedProjectPane(page.request, PROJECT_PATH);
  }

  for (const width of [375, 768, 1440]) {
    const height = width === 375 ? 812 : 900;

    test.describe(`${width}px`, () => {
      test.beforeEach(async ({ page }) => {
        await page.setViewportSize({ width, height });
      });

      test("la card che aspetta una mail lo dice nel drawer, e «Annulla» toglie l'attesa", async ({ page }) => {
        test.info().annotations.push({ type: "spec", description: "MAIL-06" });
        const state = { waits: [makeWait("wait-card-1", "card", cardId, { subjectContains: "Fattura di novembre" })] };
        const fake = await fakeMailWaits(page, state);
        await seedBoard(page);
        await page.goto("/");
        const drawer = await openCardDrawer(page);

        const banner = drawer.getByTestId("mail-wait-banner");
        await expect(banner).toBeVisible({ timeout: 10000 });
        await expect(banner.getByTestId("mail-wait")).toHaveCount(1);
        await expectWaitText(banner);
        await expect(banner.getByTestId("mail-wait-text")).toContainText("oggetto con «Fattura di novembre»");
        await expect(banner.getByTestId("mail-wait")).toHaveAttribute("data-health", "ok");
        // Nothing runs out of the banner on the right edge.
        const box = (await banner.boundingBox())!;
        expect(box.x + box.width, "il banner esce dalla finestra").toBeLessThanOrEqual(width + 0.5);

        await expectNoBlockingViolations(page, '[data-testid="mail-wait-banner"]');
        await page.screenshot({ path: `${SHOTS}/card-${width}.png` });

        const cancel = banner.getByTestId("mail-wait-cancel").getByRole("button", { name: "Annulla" });
        await expect(cancel).toBeVisible();
        await expect(cancel).toHaveText("Annulla");
        await cancel.click();
        await expect.poll(() => fake.deleted, { message: "la DELETE non è partita" }).toEqual(["wait-card-1"]);
        await expect(page.getByTestId("mail-wait-banner")).toHaveCount(0, { timeout: 10000 });
        await expect(drawer).toBeVisible();
        await page.screenshot({ path: `${SHOTS}/card-annullata-${width}.png` });
      });

      test("la chat che aspetta una mail mostra lo stesso banner, e «Annulla» lo toglie", async ({ page }) => {
        test.info().annotations.push({ type: "spec", description: "MAIL-06" });
        // The card's wait must not leak into the chat: the fake filters by owner like the server.
        const state = {
          waits: [makeWait("wait-chat-1", "chat", chatKey), makeWait("wait-card-other", "card", cardId, { from: "altra@example.com" })],
        };
        const fake = await fakeMailWaits(page, state);
        await resetPaneStore(page.request, [chatId]);
        await goToApp(page);

        // Shut panel: the row over the composer says who it waits for and until when.
        const row = page.locator(WORK_LINE);
        await expect(row.getByTestId("chat-standing")).toContainText(`Aspetta una mail da ${FROM}`, { timeout: 15000 });
        await expect(row.getByTestId("chat-standing")).not.toContainText("altra@example.com");
        // On a phone the sidebar is a sheet over the chat: fold it away so it does not cover the row.
        const sidebar = page.locator('[aria-label="Topics sidebar"]');
        if (width < 800 && (await sidebar.getAttribute("data-drawer")) === "open") {
          await page.keyboard.press("ControlOrMeta+b");
          await expect(sidebar).toHaveAttribute("data-drawer", "closed", { timeout: 5_000 });
        }
        // The hour is never the part that gets cut.
        const until = row.getByTestId("chat-standing-until");
        await expect(until).toContainText(/^fino al .+\d{2}:\d{2}$|^fino alle \d{2}:\d{2}$/);
        expect(await until.evaluate((el) => el.scrollWidth <= el.clientWidth), "until when is whole").toBe(true);
        const untilBox = (await until.boundingBox())!;
        expect(untilBox.x + untilBox.width, "the row leaves the window").toBeLessThanOrEqual(width + 0.5);
        await page.screenshot({ path: `${SHOTS}/row-${width}.png` });

        await openChatWork(page);
        const banner = page.getByTestId("mail-wait-banner");
        await expect(banner).toBeVisible({ timeout: 15000 });
        await expect(banner.getByTestId("mail-wait")).toHaveCount(1);
        await expectWaitText(banner);
        await expect(banner).not.toContainText("altra@example.com");
        const box = (await banner.boundingBox())!;
        expect(box.x + box.width, "il banner esce dalla finestra").toBeLessThanOrEqual(width + 0.5);

        await expectNoBlockingViolations(page, '[data-testid="mail-wait-banner"]');
        await page.screenshot({ path: `${SHOTS}/chat-${width}.png` });

        await banner.getByTestId("mail-wait-cancel").getByRole("button", { name: "Annulla" }).click();
        await expect.poll(() => fake.deleted, { message: "la DELETE non è partita" }).toEqual(["wait-chat-1"]);
        await expect(page.getByTestId("mail-wait-banner")).toHaveCount(0, { timeout: 10000 });
        await page.screenshot({ path: `${SHOTS}/chat-annullata-${width}.png` });
      });

      test("l'elenco delle attese aperte nel pannello della campanella, con i tre stati", async ({ page }) => {
        test.info().annotations.push({ type: "spec", description: "MAIL-06" });
        const state = {
          waits: [
            makeWait("wait-ok", "card", cardId),
            makeWait("wait-chat", "chat", chatKey, { from: "ordini@example.com" }),
            makeWait("wait-nobox", "card", cardId, { from: "banca@example.com", mailbox: "vecchia@example.com", health: "noMailbox" }),
            makeWait("wait-failed", "chat", chatKey, {
              from: "corriere@example.com", health: "lastReadFailed", error: "timeout del server di posta", failures: 3,
            }),
            makeWait("wait-expired", "card", cardId, {
              from: "ufficio@example.com", status: "expired", health: "expired",
              since: new Date(Date.now() - 80 * HOUR).toISOString(), expiresAt: new Date(Date.now() - 8 * HOUR).toISOString(),
            }),
          ],
        };
        const fake = await fakeMailWaits(page, state);
        await resetPaneStore(page.request, [chatId]);
        await goToApp(page);
        await expect(await inboxBell(page)).toBeVisible({ timeout: 15000 });

        const list = await openBellPanel(page);
        await expect(list).toContainText("Attese di una mail");
        await expect(list.getByTestId("mail-waits-count")).toHaveText("4 aperte");
        await expect(list.getByTestId("mail-wait")).toHaveCount(5);
        await expect(list.locator('[data-wait-id="wait-ok"]')).toHaveAttribute("data-health", "ok");
        await expect(list.locator('[data-wait-id="wait-ok"]')).toContainText("Card");
        await expect(list.locator('[data-wait-id="wait-chat"]')).toContainText("Chat");
        await expectWaitText(list.locator('[data-wait-id="wait-ok"]'));

        const noBox = list.locator('[data-wait-id="wait-nobox"]');
        await expect(noBox).toHaveAttribute("data-health", "noMailbox");
        await expect(noBox.getByTestId("mail-wait-state")).toContainText("Nessuna casella");
        await expect(noBox.getByTestId("mail-wait-state")).toContainText("vecchia@example.com");

        const failed = list.locator('[data-wait-id="wait-failed"]');
        await expect(failed).toHaveAttribute("data-health", "lastReadFailed");
        await expect(failed.getByTestId("mail-wait-state")).toHaveText("Ultima lettura della casella fallita (3): timeout del server di posta");

        // An expired wait says when it ran out and cannot be withdrawn any more.
        const expired = list.locator('[data-wait-id="wait-expired"]');
        await expect(expired).toHaveAttribute("data-health", "expired");
        await expect(expired.getByTestId("mail-wait-state")).toContainText(/^Scaduta il .+/);
        await expect(expired.getByTestId("mail-wait-cancel")).toHaveCount(0);
        // The other four can be.
        await expect(list.getByTestId("mail-wait-cancel")).toHaveCount(4);

        const panelBox = (await page.getByTestId("inbox-panel").boundingBox())!;
        expect(panelBox.x + panelBox.width, "il pannello esce dalla finestra").toBeLessThanOrEqual(width + 0.5);
        await list.scrollIntoViewIfNeeded();
        await expectNoBlockingViolations(page, '[data-testid="mail-waits-list"]');
        await page.screenshot({ path: `${SHOTS}/elenco-${width}.png` });

        // Cancelling from the list takes the row out and the count follows.
        await list.locator(`[data-wait-id="wait-chat"]`).getByTestId("mail-wait-cancel").getByRole("button", { name: "Annulla" }).click();
        await expect.poll(() => fake.deleted).toEqual(["wait-chat"]);
        await expect(list.locator('[data-wait-id="wait-chat"]')).toHaveCount(0, { timeout: 10000 });
        await expect(list.getByTestId("mail-waits-count")).toHaveText("3 aperte");
      });
    });
  }
});
