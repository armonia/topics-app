/**
 * THE WORK PANEL AND WHAT SHARES ITS COLUMN (CHAT-WORK-01).
 *
 * A question that waits, the small window of the chat's pages and a message opened whole on the top line are asked of
 * the page point by point: each of them, and the panel, answers for every point of its own box, whichever was opened
 * first. What is opened by choice lies over the panel. With `SHOT_DIR` set the page is photographed.
 *
 * @covers CHAT-WORK-01, TOPIC-BROWSER-01
 */
import { join } from "node:path";
import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { createTopic, deleteTopic, resetPaneStore } from "./helpers/api-fixtures";
import { openChatWork } from "./helpers/chat-work";
import { seedPrompts } from "./helpers/long-chat";
import { ownShare } from "./helpers/on-top";
import { E2E_BASE } from "./helpers/test-server";
import { hermetic } from "./fixtures/hermetic";

hermetic(test);
test.describe.configure({ timeout: 90_000 });
test.use({ locale: "it-IT" });

const PANEL = '[data-testid="chat-work-panel"]';
const DECK = '[data-testid="questions-deck"]';
const PAGES = '[data-testid="topic-browser-window"]';
const LINE = '[data-testid="my-prompt-line"]';
let topicId = "";

test.beforeEach(async ({ request }) => {
  test.info().annotations.push({ type: "spec", description: "CHAT-WORK-01" });
  topicId = (await createTopic(request, "Schede prodotto sul telefono")).id;
  await seedPrompts(request, `topic:${topicId.slice(0, 8)}`, topicId, 8);
  await request.put(`/api/topics/${topicId}/goal`, { data: { content: "Schede prodotto veloci sul telefono" } });
  await resetPaneStore(request, [topicId]);
});
test.afterEach(async ({ request }) => { await deleteTopic(request, topicId).catch(() => {}); });

const steps = async (request: APIRequestContext, count: number) => {
  const { goal } = (await (await request.get(`/api/topics/${topicId}/goal`)).json()) as { goal: { id: string } };
  await request.put(`/api/goals/${goal.id}/steps`, { data: { steps: Array.from({ length: count }, (_, i) => ({ content: `Scheda ${i + 1}: rifare le foto leggere, controllare prezzi e taglie e rileggere il testo in inglese`, status: i === 0 ? "in_progress" : "pending" })) } });
};
const ask = async (request: APIRequestContext) => {
  const asked = await request.post(`/api/sessions/${encodeURIComponent(`topic:${topicId.slice(0, 8)}`)}/open-questions`, { data: { class: "decision", question: "Il listino nuovo si chiama «Listino 2027» o «Prezzi di gennaio»?", options: [{ label: "Listino 2027" }, { label: "Prezzi di gennaio" }] } });
  expect(asked.ok(), await asked.text()).toBe(true);
};
const file = (name: string) => `/api/media?path=${encodeURIComponent(`/tmp/foto/${name}`)}`;
const FILES = ["prima.png", "dopo.png", "chiaro.png", "scuro.png", "telefono.png", "tavolo.png", "stampa.png", "listino.png"];
const pages = async (request: APIRequestContext, mode: "min" | "exp", active = 4, count = FILES.length) => {
  const tabs = FILES.slice(0, count).map((name, i) => ({ contextId: `${topicId}-${i}`, url: file(name), title: `media (${1440 + i}×900)`, openedBy: "user" }));
  expect((await request.put(`${E2E_BASE}/api/ui-state/topic-browser:${topicId}`, { data: { mode, minPos: null, expandedWidth: 480, tabs, activeContextId: tabs[active]!.contextId, promoted: [] } })).ok()).toBe(true);
};
const visit = async (page: Page, width: number) => {
  await page.setViewportSize({ width, height: 860 });
  await page.goto(`/?topic=${topicId}`);
  await expect(page.getByTestId("chat-message-input").filter({ visible: true }).first()).toBeVisible({ timeout: 25_000 });
};
const shoot = async (page: Page, name: string) => {
  if (process.env.SHOT_DIR) await page.screenshot({ path: join(process.env.SHOT_DIR, `${name}-${test.info().project.name}.png`) });
};
/** Each of these is on screen, and nothing lies over any of them. */
const allWhole = (page: Page, ...selectors: string[]) => expect(async () => {
  for (const s of selectors) {
    const shares = await ownShare(page, s);
    expect(shares, `${s} is there`).toHaveLength(1);
    expect(shares[0], `${s} answers for its own points`).toBeGreaterThanOrEqual(0.97);
  }
}).toPass({ timeout: 10_000 });
const box = async (page: Page, selector: string) => (await page.locator(selector).first().boundingBox())!;

test("a question in its column: the panel ends above it, and both are whole", async ({ page, request }) => {
  await steps(request, 24);
  await ask(request);
  await visit(page, 1024);
  await openChatWork(page);
  await expect(page.locator(PANEL)).toHaveAttribute("data-over", "true");
  await allWhole(page, PANEL, DECK);
  await shoot(page, "work-question");
  expect((await box(page, PANEL)).y + (await box(page, PANEL)).height).toBeLessThanOrEqual((await box(page, DECK)).y);
  // Its second answer, the one that was cut, takes a real click.
  await page.locator(DECK).getByRole("button", { name: /Prezzi di gennaio/ }).click();
  await expect(page.locator(DECK)).toHaveCount(0, { timeout: 15_000 });
});

for (const width of [1440, 1024]) test(`the window of the pages at ${width}: whichever is opened first, neither covers the other`, async ({ page, request }) => {
  await steps(request, 24);
  // Two pages: the rest of the bar is what the window is dragged by.
  await pages(request, "min", 1, 2);
  await visit(page, width);
  await expect(page.locator(PAGES)).toHaveAttribute("data-mode", "min", { timeout: 20_000 });
  // Left open in another sitting, where there is no room beside the text it is the row of its pages: a click brings it back whole.
  if ((await page.locator(PAGES).getAttribute("data-folded")) !== null) await page.getByTestId("topic-browser-unfold").click();
  await expect(page.locator(PAGES)).not.toHaveAttribute("data-folded");
  await openChatWork(page);
  await allWhole(page, PANEL, PAGES);
  await shoot(page, `work-pages-${width}`);
  expect((await box(page, PAGES)).y + (await box(page, PAGES)).height, "nor the row over the field").toBeLessThanOrEqual((await box(page, '[data-testid="chat-work-row"]')).y);
  // Dragged away by hand, the panel takes the room back.
  const [tight, bar] = [await box(page, PANEL), await box(page, '[data-testid="topic-browser-bar"]')];
  await page.getByTestId("chat-work-rest").click();
  await page.mouse.move(bar.x + bar.width - 110, bar.y + bar.height / 2);
  await page.mouse.down();
  await page.mouse.move(bar.x - 380, bar.y + bar.height / 2, { steps: 8 });
  await page.mouse.up();
  await expect.poll(async () => (await box(page, PANEL)).height).toBeGreaterThan(tight.height + 40);
  await allWhole(page, PANEL, PAGES);
});

test("expanded beside the chat: the panel is beside it, and a sheet when the chat is no wider than the panel", async ({ page, request }) => {
  await pages(request, "exp");
  await visit(page, 2200);
  await expect(page.locator(PAGES)).toHaveAttribute("data-mode", "exp", { timeout: 20_000 });
  await openChatWork(page);
  await allWhole(page, PANEL, PAGES);
  await shoot(page, "work-expanded-2200");
  await page.getByTestId("chat-work-close").click();
  await page.setViewportSize({ width: 800, height: 860 });
  await page.getByTestId("chat-work-toggle").filter({ visible: true }).first().click();
  await expect(page.getByTestId("chat-work-sheet")).toBeVisible();
  await shoot(page, "work-expanded-800");
});

test("a message opened whole on the top line: the panel begins under it, and no tick of the rail sticks out", async ({ page }) => {
  await visit(page, 1024);
  await expect(page.locator(LINE)).toBeVisible({ timeout: 15_000 });
  await openChatWork(page);
  await expect(page.getByTestId("my-prompt-rail")).toBeHidden();
  await page.getByTestId("my-prompt-expand").click();
  await allWhole(page, PANEL, LINE);
  await shoot(page, "work-line");
  await page.getByTestId("chat-work-close").click();
  await expect(page.getByTestId("my-prompt-rail")).toBeVisible();
});

test("as tall as what it holds; what is opened by choice lies over it", async ({ page, request }) => {
  await visit(page, 1024);
  await openChatWork(page);
  await expect.poll(async () => (await box(page, PANEL)).height, { message: "one goal and no steps: a short panel" }).toBeLessThan(160);
  await shoot(page, "work-short");
  await steps(request, 24);
  await expect.poll(async () => (await box(page, PANEL)).height).toBeGreaterThan(300);
  expect(await page.locator(`${PANEL} .work-flat`).first().evaluate((el) => el.scrollHeight - el.clientHeight), "all of it is seen").toBeLessThanOrEqual(1);
  // The commands of the field, opened after: over the panel, whole.
  await page.getByTestId("chat-message-input").filter({ visible: true }).first().fill("/");
  await expect(page.getByTestId("slash-menu-row").first()).toBeVisible();
  await expect.poll(async () => (await ownShare(page, '[role="listbox"]'))[0]).toBeGreaterThanOrEqual(0.97);
  await shoot(page, "work-commands");
  await page.keyboard.press("Escape");
  await page.getByTestId("chat-message-input").filter({ visible: true }).first().fill("");
  await page.mouse.move(300, 300);
  await page.mouse.wheel(0, -333);
  await expect(page.locator(LINE)).toBeVisible();
  await shoot(page, "work-foot");
});

test("the tabs of the window: each file by its name, and a cut one leaves no lone close", async ({ page, request }) => {
  test.info().annotations.push({ type: "spec", description: "TOPIC-BROWSER-01" });
  await pages(request, "min");
  await visit(page, 1440);
  const tabs = page.getByTestId("topic-browser-tab");
  await expect(tabs).toHaveCount(FILES.length, { timeout: 20_000 });
  await expect(page.getByTestId("topic-browser-tab-label")).toHaveText(FILES);
  await expect(page.locator('[data-testid="topic-browser-tab"][data-active="true"]')).toBeInViewport({ ratio: 0.98 });
  // Halfway through a tab on the left: its close is not there to be pressed.
  await page.getByTestId("topic-browser-strip").evaluate((el) => { el.scrollLeft = 60; });
  const cut = tabs.first();
  await expect(cut).toHaveAttribute("data-cut", "");
  await expect(cut.getByTestId("topic-browser-tab-close")).toBeHidden();
  await shoot(page, "work-tabs");
  const whole = await tabs.evaluateAll((els) => els.filter((el) => !el.hasAttribute("data-cut")).length);
  expect(whole).toBeGreaterThan(0);
});
