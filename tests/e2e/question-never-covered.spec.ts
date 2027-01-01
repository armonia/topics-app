/**
 * A QUESTION THAT WAITS, THE WINDOW OF THE PAGES AND THE WORK PANEL, ALL THREE (CHAT-WORK-01, TOPIC-BROWSER-01).
 *
 * The question is tall: two pictures to look at. It is never under anything the person has not opened since it came; the
 * panel and the window share what is left over it, and the last one asked for is seen. Boxes are measured, and the page
 * is asked point by point who is on top. With `SHOT_DIR` set it is photographed.
 *
 * @covers CHAT-WORK-01, TOPIC-BROWSER-01
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test, type APIRequestContext, type Browser, type Page } from "@playwright/test";
import { createTopic, deleteTopic } from "./helpers/api-fixtures";
import { canonicalTmpDir, removeTmpDir } from "./helpers/file-project";
import { seedPrompts } from "./helpers/long-chat";
import { ownShare } from "./helpers/on-top";
import { openSplitProject } from "./helpers/split-project";
import { E2E_BASE, E2E_DATA_DIR } from "./helpers/test-server";
import { hermetic } from "./fixtures/hermetic";

hermetic(test);
test.describe.configure({ timeout: 90_000 });

const PANEL = '[data-testid="chat-work-panel"]';
const DECK = '[data-testid="questions-deck"]';
const PAGES = '[data-testid="topic-browser-window"]';
const ROOT = canonicalTmpDir("e2e-question-covered");
const PROJECT = join(ROOT, "sito-negozio");
const MEDIA = join(E2E_DATA_DIR, ".app-data", "media", "question-never-covered");
const PICTURES = ["prima.png", "dopo.png"].map((name) => join(MEDIA, name));
let topicId = "";

test.beforeAll(async ({ browser }) => {
  mkdirSync(PROJECT, { recursive: true });
  mkdirSync(MEDIA, { recursive: true });
  const painter = await browser.newPage({ viewport: { width: 1200, height: 800 } });
  for (const [i, path] of PICTURES.entries()) {
    await painter.setContent(`<body style="margin:0;background:${i ? "#0f766e" : "#1e293b"};color:#fff;font:48px sans-serif;padding:60px">${i ? "Dopo" : "Prima"}: la vetrina</body>`);
    writeFileSync(path, await painter.screenshot());
  }
  await painter.close();
});
test.afterAll(() => { removeTmpDir(ROOT); });
test.beforeEach(async ({ request }) => {
  test.info().annotations.push({ type: "spec", description: "CHAT-WORK-01" }, { type: "spec", description: "TOPIC-BROWSER-01" });
  topicId = (await createTopic(request, "Vetrina di gennaio", { projectPath: PROJECT })).id;
  await seedPrompts(request, `topic:${topicId.slice(0, 8)}`, topicId, 6);
  await request.put(`/api/topics/${topicId}/goal`, { data: { content: "Vetrina di gennaio pronta per i saldi" } });
  const { goal } = (await (await request.get(`/api/topics/${topicId}/goal`)).json()) as { goal: { id: string } };
  await request.put(`/api/goals/${goal.id}/steps`, { data: { steps: Array.from({ length: 12 }, (_, i) => ({ content: `Reparto ${i + 1}: foto, prezzi e taglie`, status: i === 0 ? "in_progress" : "pending" })) } });
});
test.afterEach(async ({ request }) => { await deleteTopic(request, topicId).catch(() => {}); });

const ask = async (request: APIRequestContext) => {
  const question = "La vetrina nuova mette i saldi in alto e le novità sotto, con le foto più grandi e i prezzi accanto al nome. È così che la volevi? Prima e dopo, su computer e telefono. Non è ancora in linea.";
  const asked = await request.post(`/api/sessions/${encodeURIComponent(`topic:${topicId.slice(0, 8)}`)}/open-questions`, { data: { class: "visual", question, images: PICTURES, options: [{ label: "Sì, va bene così" }, { label: "Foto più piccole" }, { label: "Novità in alto" }] } });
  expect(asked.ok(), await asked.text()).toBe(true);
};
/** Three pages, the window where it was found: high on the right, over the text. */
const pages = async (request: APIRequestContext, mode: "min" | "exp" | "hidden") => {
  const tabs = ["ultimi-permessi.png", "confronto.png", "permessi.png"].map((name, i) => ({ contextId: `${topicId}-${i}`, url: `/api/media?path=${encodeURIComponent(PICTURES[i % 2]!)}&n=${name}`, title: name, openedBy: "user" }));
  expect((await request.put(`${E2E_BASE}/api/ui-state/topic-browser:${topicId}`, { data: { mode, minPos: { right: 0, bottom: 497 }, minSize: { width: 394, height: 357 }, expandedWidth: 480, tabs, activeContextId: tabs[2]!.contextId, promoted: [] } })).ok()).toBe(true);
};
const visit = (browser: Browser, width: number, files: boolean, mode: "min" | "exp" | "hidden", question = true) => openSplitProject(browser, {
  project: PROJECT, chats: [topicId], cells: [[`chat:${topicId}`]], tabs: "top", column: true, files, width, height: 900,
  before: async (request) => { await pages(request, mode); if (question) await ask(request); },
});
const shoot = async (page: Page, name: string) => {
  if (process.env.SHOT_DIR) await page.screenshot({ path: join(process.env.SHOT_DIR, `q3-${name}-${test.info().project.name}.png`) });
};
const box = async (page: Page, selector: string) => (await page.locator(selector).boundingBox())!;
/** Each is on screen and answers for all of its own box, and no two boxes meet. */
const allWhole = (page: Page, ...selectors: string[]) => expect(async () => {
  for (const s of selectors) {
    const shares = await ownShare(page, s);
    expect(shares.length, `${s} is drawn`).toBe(1);
    expect(shares[0], `${s} is whole`).toBeGreaterThanOrEqual(0.97);
  }
  const boxes = await Promise.all(selectors.map((s) => box(page, s)));
  for (const [i, a] of boxes.entries()) for (const b of boxes.slice(i + 1)) {
    const apart = a.x + a.width <= b.x + 1 || b.x + b.width <= a.x + 1 || a.y + a.height <= b.y + 1 || b.y + b.height <= a.y + 1;
    expect(apart, `${JSON.stringify(a)} and ${JSON.stringify(b)} meet`).toBe(true);
  }
}).toPass({ timeout: 12_000 });
const workButton = (page: Page) => page.getByTestId("chat-work-toggle").filter({ visible: true }).first();
const panelSeen = async (page: Page) => {
  await expect(page.locator(PANEL)).not.toHaveAttribute("data-folded");
  await expect.poll(async () => (await box(page, PANEL)).height).toBeGreaterThanOrEqual(90);
};

for (const width of [1280, 1440, 1728, 2560]) for (const files of [true, false]) test(`${width}, files ${files ? "open" : "shut"}: question, window and panel, whichever is opened last`, async ({ browser }) => {
  const page = await visit(browser, width, files, "min");
  await expect(page.locator(PAGES)).toBeVisible({ timeout: 20_000 });
  await expect(page.locator(`${DECK} img`)).toHaveCount(2);
  const name = `${width}-${files ? "files" : "wide"}`;
  await test.step("as it is found: nobody opened anything now", async () => {
    await allWhole(page, DECK, PAGES);
    const [win, field] = [await box(page, PAGES), await box(page, '[data-testid="chat-input-area"] form')];
    expect(win.x >= field.x + field.width || win.height <= 40, "the text is not under the window, or only under its row").toBe(true);
    await shoot(page, `${name}-a-found`);
  });
  await test.step("a click on the work: the panel is seen", async () => {
    await workButton(page).click();
    await panelSeen(page);
    await allWhole(page, DECK, PAGES, PANEL);
    await shoot(page, `${name}-b-panel`);
  });
  await test.step("the window is asked for: it is a page again, and the panel keeps at least its head", async () => {
    if ((await page.locator(PAGES).getAttribute("data-folded")) === null) return;
    await page.getByTestId("topic-browser-unfold").click();
    await expect(page.locator(PAGES)).not.toHaveAttribute("data-folded");
    await expect.poll(async () => (await box(page, PAGES)).height).toBeGreaterThanOrEqual(140);
    await allWhole(page, PAGES, PANEL);
    await shoot(page, `${name}-c-window`);
  });
  await test.step("and the work again: the same click, seen again, the question whole", async () => {
    if ((await page.locator(PANEL).getAttribute("data-folded")) === null) return;
    await workButton(page).click();
    await panelSeen(page);
    await allWhole(page, DECK, PAGES, PANEL);
  });
  await page.context().close();
});

test("the question comes when the window is already open by hand: it is whole all the same", async ({ browser }) => {
  const page = await visit(browser, 1440, true, "hidden", false);
  await page.getByTestId("topic-browser-reopen").click();
  await expect(page.locator(PAGES)).not.toHaveAttribute("data-folded");
  expect((await box(page, PAGES)).height).toBe(357);
  await ask(page.request);
  await expect(page.locator(`${DECK} img`)).toHaveCount(2, { timeout: 15_000 });
  await allWhole(page, DECK, PAGES);
  await shoot(page, "1440-d-arrives");
  // Its head is a real button, and so is the whole answer.
  await page.locator(DECK).getByRole("button", { name: /Novità in alto/ }).click();
  await expect(page.locator(DECK)).toHaveCount(0, { timeout: 15_000 });
  await expect(page.locator(PAGES), "the question gone, the window the person had opened is back").not.toHaveAttribute("data-folded");
  await page.context().close();
});

test("docked beside the chat: the three are apart", async ({ browser }) => {
  const page = await visit(browser, 1728, false, "exp");
  await expect(page.locator(PAGES)).toHaveAttribute("data-mode", "exp", { timeout: 20_000 });
  await allWhole(page, DECK, PAGES);
  await workButton(page).click();
  await panelSeen(page);
  await allWhole(page, DECK, PAGES, PANEL);
  await shoot(page, "1728-e-docked");
  await page.context().close();
});
