import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { goToApp } from "./helpers";
import { createTopic, deleteTopic, resetPaneStore, unarchiveTopic } from "./helpers/api-fixtures";
import { seedMessage } from "./helpers/seed-messages";
import { nextFrames } from "./helpers/frame-probe";
import { hermetic } from "./fixtures/hermetic";

hermetic(test);

/**
 * THE FIELD GROWS WITH THE TEXT, UP TO ABOUT HALF THE PANE.
 *
 * The owner (23/12): "I am writing a long prompt but the space it gives me to
 * read it is very small". The field stopped at 140 px in every pane.
 *
 * @covers CHAT-FIELD-01
 */
test.describe.configure({ timeout: 90_000 });

const lines = (n: number) => Array.from({ length: n }, (_, i) => `line ${i + 1}`).join("\n");

async function openLongChat(page: Page, request: APIRequestContext, name: string): Promise<string> {
  const { id } = await createTopic(request, name);
  const full = await (await request.get(`/api/topics/${id}`)).json();
  const sessionKey = (full.sessionKey ?? full.topic?.sessionKey) as string;
  for (let i = 0; i < 30; i++) await seedMessage(request, { sessionKey, role: i % 2 ? "assistant" : "user", content: `row ${i}: ${"words of the conversation ".repeat(6)}` });
  await unarchiveTopic(request, id);
  await resetPaneStore(request, [id]);
  await page.goto("/manifest.json", { waitUntil: "commit" }).catch(() => {});
  await page.evaluate((v) => localStorage.setItem("pane-store-focused-id", v), id);
  await goToApp(page);
  await page.keyboard.press("Escape");
  const drawer = page.locator('[aria-label="Topics sidebar"][data-drawer="open"]');
  if ((await drawer.count()) > 0) {
    await drawer.locator('[role="treeitem"]').filter({ hasText: name }).first().click();
    await expect(drawer).toHaveCount(0);
  }
  await expect(page.locator("[data-testid=chat-message]:visible").filter({ hasText: "row 29:" })).toBeInViewport({ timeout: 20_000 });
  return id;
}

const field = (page: Page) => page.locator('[data-testid="chat-message-input"]:visible');
const expand = (page: Page) => page.getByTestId("composer-expand");

/** The field, the block it lives in and the pane, in one read. */
const measure = (page: Page) => field(page).evaluate((ta: HTMLTextAreaElement) => {
  const block = ta.closest('[data-testid="chat-input-area"]')!;
  return { field: ta.offsetHeight, text: ta.scrollHeight, block: block.getBoundingClientRect().height, pane: block.parentElement!.getBoundingClientRect().height };
});

for (const [label, viewport] of Object.entries({
  "tall pane": { width: 1280, height: 900 },
  "short pane": { width: 1280, height: 420 },
  "phone": { width: 375, height: 740 },
})) {
  test.describe(label, () => {
    test.use({ viewport });

    test(`5, 40 and 400 lines: the field follows the text up to its cap (${label})`, async ({ page, request }) => {
      test.info().annotations.push({ type: "spec", description: "CHAT-FIELD-01" });
      const id = await openLongChat(page, request, "Trip to Lisbon");
      try {
        await field(page).fill(lines(5));
        const five = await measure(page);
        expect(five.field, "five lines are all in view").toBeGreaterThanOrEqual(five.text);
        await expect(expand(page)).toHaveCount(0);

        for (const n of [40, 400]) {
          await field(page).fill(lines(n));
          await expect(expand(page)).toBeVisible();
          const m = await measure(page);
          const cap = Math.max(140, m.pane / 2 - (m.block - m.field));
          expect(Math.abs(m.field - cap), `${n} lines: field ${m.field}, cap ${cap}`).toBeLessThanOrEqual(2);
        }

        await expand(page).click();
        await expect(expand(page)).toHaveAttribute("aria-pressed", "true");
        const big = await measure(page);
        expect(big.field).toBeLessThanOrEqual(Math.max(140, big.pane * 0.8));
        if (viewport.height > 500) expect(big.block / big.pane).toBeGreaterThan(0.75);
        await expand(page).click();
        await expect(expand(page)).toHaveAttribute("aria-pressed", "false");
      } finally {
        await deleteTopic(request, id);
      }
    });
  });
}

// The phone's field has a larger type and its own padding: every measure is
// compared with this field's own, not with the desktop's.
for (const [label, viewport] of Object.entries({ "desktop": { width: 1280, height: 900 }, "phone": { width: 375, height: 740 } })) {
  test(`the cap follows the pane, the text and the caret stay, the send gives the size back (${label})`, async ({ page, request }) => {
    test.info().annotations.push({ type: "spec", description: "CHAT-FIELD-01" });
    await page.setViewportSize(viewport);
    await page.route(/\/api\/chat$/, (route) => route.request().method() === "POST"
      ? route.fulfill({ status: 200, headers: { "Content-Type": "text/event-stream" }, body: "data: [DONE]\n\n" })
      : route.fallback());
    const id = await openLongChat(page, request, "Trip to Porto");
    try {
      const rest = await measure(page);
      await field(page).fill(lines(80));
      const tall = await measure(page);
      await page.setViewportSize({ width: viewport.width, height: viewport.height - 200 });
      // Half of what the pane lost, less what the field cannot give under its floor.
      await expect.poll(async () => { const m = await measure(page); return Math.abs(m.field - Math.max(140, m.pane / 2 - (m.block - m.field))); }).toBeLessThanOrEqual(2);
      expect((await measure(page)).field, "the field gave room back").toBeLessThan(tall.field);
      await page.setViewportSize(viewport);
      await expect.poll(async () => (await measure(page)).field).toBe(tall.field);

      // The caret in the middle, the field focused: enlarging keeps both.
      await field(page).evaluate((ta: HTMLTextAreaElement) => { ta.focus(); ta.setSelectionRange(40, 40); });
      await expand(page).click();
      const kept = await field(page).evaluate((ta: HTMLTextAreaElement) => ({ at: ta.selectionStart, focused: document.activeElement === ta, text: ta.value }));
      expect(kept).toEqual({ at: 40, focused: true, text: lines(80) });

      // Writing further down does not scroll the field back to its top.
      await field(page).evaluate((ta: HTMLTextAreaElement) => { ta.setSelectionRange(ta.value.length, ta.value.length); ta.scrollTop = ta.scrollHeight; });
      await page.keyboard.type("x");
      const below = await field(page).evaluate((ta: HTMLTextAreaElement) => {
        const css = getComputedStyle(ta);
        return { px: ta.scrollHeight - ta.clientHeight - ta.scrollTop, line: parseFloat(css.lineHeight) + parseFloat(css.paddingBottom) };
      });
      expect(below.px, "the line being written is in view: less than a line of this field is below").toBeLessThan(below.line);

      await page.keyboard.press("Enter");
      await expect(field(page)).toHaveValue("");
      expect((await measure(page)).field, "the size of the empty field").toBe(rest.field);
      await field(page).fill(lines(80));
      await expect(expand(page)).toHaveAttribute("aria-pressed", "false");
    } finally {
      await deleteTopic(request, id);
    }
  });
}

test("a reader further up is not moved while the field grows", async ({ page, request }) => {
  test.info().annotations.push({ type: "spec", description: "CHAT-FIELD-01" });
  await page.setViewportSize({ width: 1280, height: 900 });
  const id = await openLongChat(page, request, "Trip to Faro");
  try {
    await page.locator('[data-testid="chat-message"]:visible').last().hover();
    await page.mouse.wheel(0, -700);
    const row = page.locator('[data-testid="chat-message"]').filter({ hasText: "row 20:" });
    await expect(row).toBeInViewport();
    // At rest: two equal readings in a row.
    let last = -1;
    await expect.poll(async () => { const y = (await row.boundingBox())!.y; const still = y === last; last = y; return still; }).toBe(true);
    await field(page).fill(lines(60));
    await expect(expand(page)).toBeVisible();
    await expand(page).click();
    await nextFrames(page, 20);
    expect(Math.abs((await row.boundingBox())!.y - last)).toBeLessThanOrEqual(1);
  } finally {
    await deleteTopic(request, id);
  }
});

// A step short enough to stay within what counts as the bottom: Virtuoso took
// the reader back to the last row by itself, and the guard that refuses it did
// not know the bottom had moved by the height the field had gained.
test("a reader one step up from the end is not taken back while the field grows", async ({ page, request }) => {
  test.info().annotations.push({ type: "spec", description: "CHAT-FIELD-01" });
  await page.setViewportSize({ width: 1280, height: 900 });
  const id = await openLongChat(page, request, "Trip to Braga");
  const rowTop = async () => (await page.locator('[data-testid="chat-message"]:visible').filter({ hasText: "row 27:" }).boundingBox())!.y;
  try {
    await page.locator('[data-testid="chat-message"]:visible').last().hover();
    const parked = await rowTop();
    await page.mouse.wheel(0, -40);
    await expect.poll(rowTop).toBeGreaterThan(parked + 20);
    await nextFrames(page, 20);
    const read = await rowTop();
    await field(page).fill(lines(60));
    await nextFrames(page, 20);
    expect(Math.abs((await rowTop()) - read), "grown").toBeLessThanOrEqual(1);
    await expand(page).click();
    await nextFrames(page, 20);
    expect(Math.abs((await rowTop()) - read), "enlarged").toBeLessThanOrEqual(1);
    await expand(page).click();
    await nextFrames(page, 20);
    expect(Math.abs((await rowTop()) - read), "reduced").toBeLessThanOrEqual(1);
  } finally {
    await deleteTopic(request, id);
  }
});
