/**
 * THE FIELD IN USE STAYS WHOLE ABOVE THE ON-SCREEN KEYBOARD, ON ANY DEVICE.
 *
 * No headless engine draws a keyboard, so the visual viewport is shortened the
 * way iOS 26.5 does it, with the numbers read on an iPhone 17 and on an iPad
 * Pro 11 (27/12): `height` drops, the page's own height does not.
 *
 * @covers KEYBOARD-01
 * @covers KEYBOARD-02
 * @covers KEYBOARD-03
 * @covers KEYBOARD-04
 */
import { test, expect, type Locator, type Page } from "@playwright/test";
import { createTopic, deleteTopic, resetPaneStore } from "./helpers/api-fixtures";
import { E2E_BASE } from "./helpers/test-server";
import { hermetic } from "./fixtures/hermetic";

hermetic(test);
test.use({ hasTouch: true, viewport: { width: 390, height: 812 } });

/** What the keyboard leaves in view on each screen. */
const SCREENS = [
  { name: "phone", width: 390, height: 812, left: 409 },
  { name: "tablet upright", width: 834, height: 1108, left: 768 },
  { name: "tablet lying down", width: 1194, height: 748, left: 320 },
] as const;
const EIGHT_ROWS = Array.from({ length: 8 }, (_, i) => `Row ${i + 1} of the message being written`).join("\n");

let topicId = "";
test.beforeAll(async ({ request }) => {
  topicId = (await createTopic(request, `Keyboard ${Date.now()}`)).id;
  for (let i = 0; i < 20; i++) {
    await request.post(`${E2E_BASE}/api/topics/${topicId}/system-message`, { data: { content: `#${i + 1} a line of conversation long enough to fill the screen` } });
  }
});
test.beforeEach(async ({ request }) => { await resetPaneStore(request, [topicId]); });
test.afterAll(async ({ request }) => {
  await resetPaneStore(request, []);
  await deleteTopic(request, topicId);
});

async function viewport(page: Page, values: { height: number; scale?: number } | null): Promise<void> {
  await page.evaluate((v) => {
    const vv = window.visualViewport!;
    for (const name of ["height", "scale"] as const) Reflect.deleteProperty(vv, name);
    if (v) for (const [name, value] of Object.entries(v)) Object.defineProperty(vv, name, { configurable: true, value });
    vv.dispatchEvent(new Event("resize"));
  }, values);
}

async function openChat(page: Page): Promise<Locator> {
  // The phone's drawer closed, or it covers the chat.
  await page.addInitScript(() => localStorage.setItem("topics-mobile-drawer-collapsed", "1"));
  await page.goto(`${E2E_BASE}/topic/${topicId}`);
  const field = page.getByTestId("chat-message-input").first();
  await expect(field).toBeVisible({ timeout: 20_000 });
  await field.tap();
  await expect(field).toBeFocused();
  return field;
}

const edges = async (at: Locator) => {
  const box = (await at.boundingBox())!;
  return { top: Math.round(box.y), bottom: Math.round(box.y + box.height) };
};

for (const screen of SCREENS) {
  test(`KEYBOARD-01: ${screen.name}, the field stands on the keyboard and goes back when it closes`, async ({ page }) => {
    await page.setViewportSize({ width: screen.width, height: screen.height });
    const field = await openChat(page);
    const rest = await edges(field);
    expect(rest.bottom, "at rest the field is where the keyboard comes up").toBeGreaterThan(screen.left);

    await viewport(page, { height: screen.left });
    const area = page.getByTestId("chat-input-area").first();
    await expect.poll(async () => (await edges(area)).bottom, { message: "the composer ends on the keyboard's edge" }).toBe(screen.left);
    expect((await edges(field)).bottom).toBeLessThanOrEqual(screen.left);

    await field.fill(EIGHT_ROWS);
    await expect.poll(async () => (await edges(field)).bottom, { message: "eight rows too" }).toBeLessThanOrEqual(screen.left);
    expect((await edges(field)).top, "and it does not grow over the header").toBeGreaterThanOrEqual(40);

    await field.fill("");
    await viewport(page, null);
    await expect.poll(async () => edges(field), { message: "no room is left behind" }).toEqual(rest);
  });

  test(`KEYBOARD-01b: ${screen.name}, a sheet or a palette ends on the keyboard too`, async ({ page }) => {
    await page.setViewportSize({ width: screen.width, height: screen.height });
    await openChat(page);
    await page.keyboard.press("ControlOrMeta+k");
    const palette = page.getByTestId("command-palette");
    await expect(palette).toBeVisible();
    await viewport(page, { height: screen.left });
    await expect.poll(async () => (await edges(palette)).bottom).toBeLessThanOrEqual(screen.left);
    const typing = palette.locator("input, textarea").first();
    expect((await edges(typing)).bottom).toBeLessThanOrEqual(screen.left);
  });
}

test("KEYBOARD-02: a phone turned on its side and back still sees its keyboard", async ({ page }) => {
  const field = await openChat(page);
  await page.setViewportSize({ width: 874, height: 402 });
  await expect(field).toBeVisible();
  await page.setViewportSize({ width: 390, height: 812 });
  await expect(page.getByTestId("mobile-pane-title")).toBeVisible();
  await viewport(page, { height: 409 });
  await expect.poll(async () => (await edges(field)).bottom).toBeLessThanOrEqual(409);
});

test("KEYBOARD-03: fingers zooming in and a hardware keyboard reserve nothing", async ({ page }) => {
  const field = await openChat(page);
  const rest = await edges(field);
  await viewport(page, { height: 406, scale: 2 });
  // Said by the app itself: a chat has no bottom row to look at (MOBILE-CHROME-17).
  const keyboard = page.locator('html[data-keyboard="open"]');
  await expect(keyboard, "a zoom is no keyboard").toHaveCount(0);
  expect(await edges(field)).toEqual(rest);
  await viewport(page, { height: 797 });
  await expect(keyboard).toHaveCount(0);
  expect(await edges(field)).toEqual(rest);
});

test("KEYBOARD-04: on a phone on its side the field keeps below the header, with the caret's line in view", async ({ page }) => {
  await page.setViewportSize({ width: 874, height: 402 });
  const field = await openChat(page);
  await field.fill(EIGHT_ROWS);
  await viewport(page, { height: 126 });
  await expect.poll(async () => (await edges(field)).bottom).toBeLessThanOrEqual(126);
  expect((await edges(field)).top).toBeGreaterThanOrEqual(38);
  expect(await field.evaluate((el: HTMLTextAreaElement) => el.scrollHeight - el.clientHeight - el.scrollTop), "the caret is on the last row").toBeLessThanOrEqual(6);
});
