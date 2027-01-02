/**
 * THE PICTURES OF A QUESTION ARE LARGE ENOUGH TO DECIDE BY LOOKING.
 *
 * A pinned question could not carry pictures, so the agent wrote «the photos
 * are in my message» and the person, reading the question at the top, did not
 * find them. The question that stops the agent did carry them, as thumbnails
 * too small to judge. Both now draw them large, open them full screen with
 * zoom, and move from one to the other. The page runs off the server's origin,
 * as in the desktop shell.
 *
 * @covers OPENQ-10
 * @covers ASK-01
 */
import { copyFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, type Locator, type Page } from "@playwright/test";
import { test } from "./fixtures/chat.fixture";
import { hermetic } from "./fixtures/hermetic";
import { goToApp, openTopic } from "./helpers";
import { createTopic, deleteTopic, resetPaneStore } from "./helpers/api-fixtures";
import { expectPainted, pageOffTheServer } from "./helpers/other-origin";
import { openPhoneHomeTools } from "./helpers/phone-home-tools";
import { bandedPng } from "./helpers/png-fixture";
import { seedMessage } from "./helpers/seed-messages";
import { E2E_DATA_DIR } from "./helpers/test-server";
import { VIDEO_ON } from "./video-evidence";

hermetic(test);
test.use({ video: VIDEO_ON });

const MEDIA_DIR = join(E2E_DATA_DIR, ".app-data", "media", "open-question-images");
const file = (name: string) => join(MEDIA_DIR, name);
const SHOTS = "test-results/visual-proof";
const SIZES = [[375, 812], [768, 1024], [1440, 900], [3440, 1440]] as const;
/** The least a picture in a row measures on a desktop. */
const MIN_ROW_HEIGHT = 240;

test.describe("Pictures of a question", () => {
  let topicId: string;
  let topicName: string;
  let sessionKey: string;
  let base: string;

  test.beforeAll(async ({ request }) => {
    mkdirSync(MEDIA_DIR, { recursive: true });
    copyFileSync(join("landing", "public", "img", "readme-board.jpg"), file("board.jpg"));
    copyFileSync(join("landing", "public", "img", "readme-topics.jpg"), file("chat.jpg"));
    writeFileSync(file("wide.png"), bandedPng(1280, 720));
    topicName = `openq-images-${Date.now()}`;
    topicId = (await createTopic(request, topicName)).id;
    const full = await (await request.get(`/api/topics/${topicId}`)).json();
    sessionKey = full.sessionKey ?? full.topic?.sessionKey;
    base = `/api/sessions/${encodeURIComponent(sessionKey)}/open-questions`;
    for (let i = 0; i < 6; i++) await seedMessage(request, { sessionKey, role: i % 2 ? "assistant" : "user", content: `Line ${i} of the conversation, still readable behind the question.` });
  });

  test.afterAll(async ({ request }) => {
    if (topicId) await deleteTopic(request, topicId);
  });

  test.beforeEach(async ({ request }) => {
    await resetPaneStore(request, [topicId]);
    const left = await (await request.get(base)).json();
    for (const q of left.questions ?? []) await request.delete(`${base}/${q.id}`);
  });

  async function openChat(page: Page, [width, height]: readonly [number, number], messageInput: Locator) {
    await page.setViewportSize({ width, height });
    await pageOffTheServer(page);
    await goToApp(page);
    await page.keyboard.press("Escape");
    await openTopic(page, new RegExp(topicName));
    await messageInput.waitFor({ state: "visible", timeout: 15_000 });
  }

  /** The chat request answered here, the text of each answer kept. */
  async function stubChat(page: Page): Promise<string[]> {
    const sent: string[] = [];
    await page.route(/\/api\/chat$/, async (route) => {
      if (route.request().method() !== "POST") return route.fallback();
      const body = route.request().postData() ?? "";
      sent.push(body);
      const messages = (JSON.parse(body) as { messages?: { content: string }[] }).messages;
      await page.request.post(`/api/test/topics/${topicId}/session-row`, { data: { role: "user", content: messages?.at(-1)?.content ?? body } });
      return route.fulfill({ status: 200, headers: { "Content-Type": "text/event-stream" }, body: "data: [DONE]\n\n" });
    });
    return sent;
  }

  const boxes = (images: Locator) => images.evaluateAll((els) => els.map((el) => {
    const { x, y, width, height } = el.getBoundingClientRect();
    return { x, y, width, height };
  }));

  /** Two pictures: beside each other and tall on a desktop, one under the other and as wide as the card on a phone. */
  async function expectLarge(images: Locator, card: Locator, width: number) {
    await expect(images).toHaveCount(2);
    for (const image of await images.all()) {
      await image.scrollIntoViewIfNeeded();
      await expectPainted(image);
    }
    const [a, b] = await boxes(images);
    const cardWidth = (await card.boundingBox())!.width;
    if (width === 375) {
      expect(b!.y).toBeGreaterThanOrEqual(a!.y + a!.height);
      for (const box of [a!, b!]) expect(box.width).toBeGreaterThan(cardWidth * 0.85);
    } else if (width >= 1440) {
      expect(b!.x).toBeGreaterThanOrEqual(a!.x + a!.width);
      for (const box of [a!, b!]) expect(box.height).toBeGreaterThanOrEqual(MIN_ROW_HEIGHT);
    }
  }

  /** Full screen, zoom, the other picture, and back. */
  async function lookThrough(page: Page, width: number, height: number) {
    const viewer = page.getByTestId("image-lightbox");
    const picture = viewer.locator("img");
    await expectPainted(picture);
    await expect(viewer.getByTestId("lightbox-counter")).toHaveText(/1\D+2/);
    // The picture touches two opposite edges of the screen.
    await expect.poll(async () => {
      const box = (await picture.boundingBox())!;
      return Math.max(box.width / width, box.height / height);
    }).toBeGreaterThan(0.98);
    const before = (await picture.boundingBox())!.width;
    const firstSrc = await picture.getAttribute("src");
    await picture.click();
    await expect.poll(async () => (await picture.boundingBox())!.width).toBeGreaterThan(before * 2);
    await picture.click();
    await viewer.getByTestId("lightbox-next").click();
    await expect(viewer.getByTestId("lightbox-counter")).toHaveText(/2\D+2/);
    await expectPainted(picture);
    expect(await picture.getAttribute("src")).not.toBe(firstSrc);
    await page.keyboard.press("ArrowLeft");
    await expect(viewer.getByTestId("lightbox-counter")).toHaveText(/1\D+2/);
    await page.keyboard.press("Escape");
    await expect(viewer).toHaveCount(0);
  }

  for (const size of SIZES) {
    const [width, height] = size;

    test(`pinned question: two pictures are large, enlarge, fold and leave the answer in reach at ${width}`, async ({ page, request, chatPage }) => {
      const sent = await stubChat(page);
      const posed = await request.post(base, {
        data: { class: "decision", question: "Which of the two screens goes on the home page?", images: [file("board.jpg"), file("chat.jpg")], options: [{ label: "The board", recommended: true }, { label: "The chat" }] },
      });
      expect(posed.status()).toBe(201);
      await openChat(page, size, chatPage.messageInput);
      const card = page.getByTestId("open-question");
      await expect(card).toHaveCount(1, { timeout: 15_000 });
      const images = card.getByTestId("ask-question-image");
      try {
        await expectLarge(images, card, width);
        await images.first().scrollIntoViewIfNeeded();
      } finally {
        await page.screenshot({ path: `${SHOTS}/open-question-images-${width}.png` });
      }
      await expect(card.getByTestId("ask-image-enlarge").first()).toBeVisible();
      for (const option of await card.getByTestId("open-question-option").all()) await expect(option).toBeInViewport({ ratio: 1 });
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);

      await images.first().click();
      await expectPainted(page.getByTestId("image-lightbox").locator("img"));
      await page.screenshot({ path: `${SHOTS}/open-question-viewer-${width}.png` });
      await lookThrough(page, width, height);
      // Looking answered nothing.
      expect(sent).toHaveLength(0);
      await expect(card).toHaveCount(1);

      // The card stays clear of the title bar: its fold command can always be pressed.
      expect((await page.getByTestId("questions-deck-fold").boundingBox())!.y).toBeGreaterThan(48);
      // Folded, the conversation is back; opened again, so are the pictures.
      const tall = (await card.boundingBox())!.height;
      await page.getByTestId("questions-deck-fold").click();
      await expect(page.getByTestId("questions-deck-folded")).toBeVisible();
      expect((await card.boundingBox())!.height).toBeLessThan(Math.min(90, tall));
      // And the composer does not cover what is left of it.
      await expect.poll(async () => {
        const question = (await page.getByTestId("questions-deck-folded").boundingBox())!;
        return (await chatPage.messageInput.boundingBox())!.y - (question.y + question.height);
      }).toBeGreaterThan(0);
      await page.screenshot({ path: `${SHOTS}/open-question-folded-${width}.png` });
      await page.getByTestId("questions-deck-fold").click();
      await expect(images.first()).toBeVisible();

      await card.getByTestId("open-question-option").filter({ hasText: "The board" }).click();
      await expect(card).toHaveCount(0, { timeout: 10_000 });
      expect(sent).toHaveLength(1);
      expect(sent[0]).toContain("The board");
    });

    test(`blocking question: two option pictures are large and enlarge without choosing at ${width}`, async ({ page, request, chatPage }) => {
      const id = `ask-images-${width}`;
      const questions = [{
        class: "decision", question: "Which of the two screens goes on the home page?",
        header: "Screen",
        options: [{ label: "The board", image: file("board.jpg"), description: "The cards of a project, column by column." }, { label: "The chat", image: file("chat.jpg") }],
        multiSelect: false,
      }];
      await seedMessage(request, { sessionKey, role: "user", content: "help me decide" });
      await seedMessage(request, {
        sessionKey, role: "assistant", content: "I need a choice:",
        toolCalls: [{ id, name: "mcp__topics__ask_user_question", args: { questions }, status: "waiting_for_input", startedAt: Date.now() - 4_000, userInputSchema: { kind: "questions", questions } }],
      });
      await openChat(page, size, chatPage.messageInput);
      const card = page.getByTestId("deck-blocking-ask");
      await expect(card).toBeVisible({ timeout: 15_000 });
      const images = card.getByTestId("ask-option-image");
      try {
        await expectLarge(images, card, width);
        await images.first().scrollIntoViewIfNeeded();
      } finally {
        await page.screenshot({ path: `${SHOTS}/blocking-ask-images-${width}.png` });
      }
      await card.getByTestId("ask-option-image-zoom").first().click();
      await lookThrough(page, width, height);
      await expect(card.locator('input[type="radio"]:checked')).toHaveCount(0);
      await images.nth(1).click();
      await expect(card.locator('input[type="radio"][value="The chat"]')).toBeChecked();
      await expect(card.getByTestId("ask-submit")).toBeEnabled();
      await expect(card.getByTestId("ask-submit")).toBeInViewport({ ratio: 1 });
      await card.getByTestId("ask-submit").click();
      await expect(card).toHaveCount(0, { timeout: 15_000 });
    });
  }

  for (const size of [[375, 812], [1440, 900]] as const) {
    test(`one picture alone takes the card's width at ${size[0]}`, async ({ page, request, chatPage }) => {
      expect((await request.post(base, { data: { class: "decision", question: "Is this the right screen?", images: [file("wide.png")], options: ["Yes", "No"] } })).status()).toBe(201);
      await openChat(page, size, chatPage.messageInput);
      const card = page.getByTestId("open-question");
      const image = card.getByTestId("ask-question-image");
      await expectPainted(image);
      await page.screenshot({ path: `${SHOTS}/open-question-single-${size[0]}.png` });
      expect((await image.boundingBox())!.width).toBeGreaterThan((await card.boundingBox())!.width * 0.9);
    });

    test(`the bell says there are pictures, opens them and stays open at ${size[0]}`, async ({ page, request, chatPage }) => {
      const sent = await stubChat(page);
      expect((await request.post(base, {
        data: { class: "decision", question: "Which screen?", options: [{ label: "Board", image: file("board.jpg") }, { label: "Chat", image: file("chat.jpg") }] },
      })).status()).toBe(201);
      await openChat(page, size, chatPage.messageInput);
      const card = page.getByTestId("open-question");
      await expectLarge(card.getByTestId("ask-question-image"), card, size[0]);
      await page.screenshot({ path: `${SHOTS}/open-question-options-${size[0]}.png` });
      const bell = size[0] === 375 ? (await openPhoneHomeTools(page)).getByTestId("inbox-button") : page.getByTestId("inbox-button");
      await bell.click();
      const row = page.locator("[data-open-question]");
      await expect(row).toHaveCount(1, { timeout: 10_000 });
      await expect(row.getByTestId("ask-pictures-button")).toContainText("2");
      await page.screenshot({ path: `${SHOTS}/open-question-bell-${size[0]}.png` });
      await row.getByTestId("ask-pictures-button").click();
      await lookThrough(page, size[0], size[1]);
      await expect(row).toHaveCount(1);
      expect(sent).toHaveLength(0);
      // At rest a question is one line: «Answer» opens its choices (HOLD-31).
      await row.getByTestId("bell-answer").click();
      await row.getByTestId("open-question-option").filter({ hasText: "Chat" }).click();
      await expect(row).toHaveCount(0, { timeout: 10_000 });
      expect(sent.at(-1)).toContain("Chat");
    });
  }
});
