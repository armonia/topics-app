/**
 * NEWTAB-ARC-05d: a chat that is not born gives the text back.
 *
 * Enter in a new tab makes the chat on the server. When the server refuses, or
 * is not there, what was written must be in front of the person, said to be
 * unsent, and still there after a reload: in the app's own row the tab has
 * already become a chat, in a project it is still the new tab.
 *
 * @covers NEWTAB-ARC-05
 */
import { test, expect, type Page } from "@playwright/test";
import { goToApp } from "./helpers";
import { closeAllBrowserContexts, createTopic, deleteTopic, resetPaneStore, resetProjectPanes, seedPaneStore, seedProjectInnerPanes, seedProjectPane } from "./helpers/api-fixtures";
import { canonicalTmpDir, removeTmpDir } from "./helpers/file-project";
import { hermetic } from "./fixtures/hermetic";
import { mkdirSync } from "node:fs";
import { bringTabForward } from "./helpers/tab-front";

hermetic(test);

const TEXT = "scrivi la lettera al fornitore, con calma";
const PIXEL = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const FAILED = /La chat non si è aperta|The chat did not open/;

let blank = "";
let topicId = "";

test.beforeEach(async ({ request }) => {
  blank = `browser:send-fails-${Date.now()}`;
  topicId = (await createTopic(request, `E2E-SendFails-${Date.now()}`)).id;
});
test.afterEach(async ({ request }) => {
  await closeAllBrowserContexts(request);
  await deleteTopic(request, topicId).catch(() => {});
});

const isCreate = (url: string) => new URL(url).pathname === "/api/topics";

/** Every new chat is refused, by the server or by the network. */
async function refuseChats(page: Page, how: "500" | "offline"): Promise<() => number> {
  let asked = 0;
  await page.route((url) => isCreate(url.href), (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    asked += 1;
    return how === "500"
      ? route.fulfill({ status: 500, contentType: "application/json", body: '{"error":"no"}' })
      : route.abort("internetdisconnected");
  });
  return () => asked;
}

/** `alone`: no chat was ever drawn in this window, so its code is not here yet
 *  and the refusal lands before the pane that would show the text. */
async function seedRow(request: Parameters<typeof seedPaneStore>[0], alone = false) {
  const openedAt = Date.now();
  await seedPaneStore(request, () => ({
    panes: {
      ...(alone ? {} : { [topicId]: { id: topicId, type: "chat", title: "First on screen", openedAt } }),
      [blank]: { id: blank, type: "browser", title: "", openedAt },
    },
    groups: { "group:default": { id: "group:default", paneIds: alone ? [blank] : [topicId, blank], splitRatio: 1, splitAxis: "horizontal" } },
    projects: {},
    groupOrder: ["group:default"],
    closedStack: [],
  }));
}

async function openBlank(page: Page) {
  await page.locator(`[data-testid^="pane-tab-"][data-pane-id="${blank}"]`).first().click();
  const field = page.getByTestId("browser-new-tab-input").locator("visible=true");
  await expect(page.getByTestId("browser-new-tab")).toBeVisible({ timeout: 20_000 });
  return field;
}
const pasteImage = (page: Page) => page.getByTestId("browser-new-tab-input").evaluate((el, b64) => {
  const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
  const data = new DataTransfer();
  data.items.add(new File([bytes], "pixel.png", { type: "image/png" }));
  el.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
}, PIXEL);
const composer = (page: Page) => page.locator('[data-testid="chat-input-area"] textarea').locator("visible=true");

for (const [how, alone] of [["500", false], ["500", true], ["offline", false], ["offline", true]] as const) {
  test(`in the app's own row (${how}${alone ? ", no chat drawn yet" : ""}): the text is in the chat's field, said to be unsent, and survives a reload`, async ({ page, request }) => {
    await seedRow(request, alone);
    const asked = await refuseChats(page, how);
    await goToApp(page);
    const field = await openBlank(page);
    await field.fill(TEXT);
    await field.press("Control+Enter");
    await expect.poll(asked).toBeGreaterThan(0);
    await expect(composer(page)).toHaveValue(TEXT, { timeout: 10_000 });
    await expect(page.getByText(FAILED).first()).toBeVisible();
    await page.reload();
    await expect(composer(page)).toHaveValue(TEXT, { timeout: 20_000 });
  });
}

test("in the app's own row: a picture already attached comes back with the text", async ({ page, request }) => {
  await seedRow(request);
  const asked = await refuseChats(page, "500");
  await goToApp(page);
  const field = await openBlank(page);
  await field.fill(TEXT);
  await pasteImage(page);
  await expect(page.getByTestId("new-tab-images")).toBeVisible();
  await field.press("Control+Enter");
  await expect.poll(asked).toBeGreaterThan(0);
  await expect(composer(page)).toHaveValue(new RegExp(TEXT), { timeout: 10_000 });
  expect(await composer(page).inputValue(), "the uploaded picture is named in the message").toMatch(/\.png/);
});

test("a slow server: the message on its way is not also in the chat's field", async ({ page, request }) => {
  await seedRow(request);
  let release!: () => void;
  const held = new Promise<void>((ok) => { release = ok; });
  let asked = 0;
  await page.route((url) => isCreate(url.href), async (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    asked += 1;
    await held;
    await route.fulfill({ status: 500, contentType: "application/json", body: '{"error":"no"}' });
  });
  await goToApp(page);
  const field = await openBlank(page);
  await field.fill(TEXT);
  await field.press("Control+Enter");
  await expect.poll(() => asked).toBe(1);
  await expect(composer(page)).toBeVisible({ timeout: 10_000 });
  await expect(page.getByText(TEXT).first(), "it is in the conversation").toBeVisible();
  // Every frame of a second, not one look: it used to come back a moment later.
  const seen = await composer(page).evaluate((el) => new Promise<string[]>((done) => {
    const values = new Set<string>(); const until = performance.now() + 1_000;
    const look = () => { values.add((el as HTMLTextAreaElement).value); if (performance.now() < until) requestAnimationFrame(look); else done([...values]); };
    look();
  }));
  expect(seen).toEqual([""]);
  // Written meanwhile: neither of the two texts is lost.
  await composer(page).fill("e aggiungi la data");
  release();
  await expect(composer(page), "refused in the end: it comes back").toHaveValue(`${TEXT}\n\ne aggiungi la data`, { timeout: 10_000 });
  await page.reload();
  await expect(composer(page)).toHaveValue(`${TEXT}\n\ne aggiungi la data`, { timeout: 20_000 });
});

test("a slow server that says yes: what was written meanwhile stays in the chat's field", async ({ page, request }) => {
  await seedRow(request);
  await page.route("**/api/chat", (route) => (route.request().method() === "POST" ? route.fulfill({ status: 200, contentType: "text/event-stream", body: "" }) : route.fallback()));
  let release!: () => void;
  const held = new Promise<void>((ok) => { release = ok; });
  let born = "";
  await page.route((url) => isCreate(url.href), async (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    await held;
    const answer = await route.fetch();
    born = (await answer.json()).id ?? "";
    await route.fulfill({ response: answer });
  });
  await goToApp(page);
  const field = await openBlank(page);
  await field.fill(TEXT);
  await field.press("Control+Enter");
  await expect(composer(page)).toBeVisible({ timeout: 10_000 });
  await composer(page).fill("e aggiungi la data");
  release();
  await expect(page.locator('[data-testid^="pane-tab-"][data-pane-id^="draft:"]')).toHaveCount(0, { timeout: 15_000 });
  await expect(composer(page)).toHaveValue("e aggiungi la data");
  if (born) await deleteTopic(request, born).catch(() => {});
});

test("closing the tab leaves no text behind, and reopening it brings the text back", async ({ page, request }) => {
  await seedRow(request);
  await goToApp(page);
  const field = await openBlank(page);
  await field.fill(TEXT);
  const stored = () => page.evaluate((id) => localStorage.getItem(`new-tab-text:${id}`), blank);
  expect(await stored(), "another window of the app can read it").toBe(TEXT);
  await page.locator(`[data-testid^="pane-tab-"][data-pane-id="${blank}"]`).first().getByTestId("pane-tab-close").click({ force: true });
  await expect.poll(stored, { timeout: 15_000, message: "nothing of a closed tab is left under its name" }).toBeNull();
  await expect(page.locator(`[data-pane-id="${blank}"]`)).toHaveCount(0);
  await page.keyboard.press("Meta+Shift+T");
  await page.locator(`[data-testid^="pane-tab-"][data-pane-id="${blank}"]`).first().click({ timeout: 15_000 });
  await expect(page.getByTestId("browser-new-tab-input").locator("visible=true")).toHaveValue(TEXT, { timeout: 15_000 });
});

test.describe("inside a project", () => {
  let dir = "";
  test.beforeEach(async ({ request }) => {
    dir = canonicalTmpDir("e2e-send-fails");
    mkdirSync(dir, { recursive: true });
    // The project joins the tabs that are there, and the test before leaves an empty one.
    await resetPaneStore(request, []);
    await resetProjectPanes(request, dir);
    await seedProjectPane(request, dir);
    await seedProjectInnerPanes(request, dir, [{ id: blank, type: "browser", title: "" }]);
  });
  test.afterEach(() => removeTmpDir(dir));

  test("the new tab stays, with the text and the picture; the text survives a reload", async ({ page }) => {
    const asked = await refuseChats(page, "500");
    await goToApp(page);
    await bringTabForward(page.locator(`[data-pane-id="project:${encodeURIComponent(dir)}"]`).first());
    const field = await openBlank(page);
    await field.fill(TEXT);
    await pasteImage(page);
    await expect(page.getByTestId("new-tab-images")).toBeVisible();
    await field.press("Control+Enter");
    await expect.poll(asked).toBeGreaterThan(0);
    await expect(page.getByText(FAILED).first()).toBeVisible();
    await expect(field).toHaveValue(TEXT);
    await expect(page.getByTestId("new-tab-images")).toBeVisible();
    await page.reload();
    await expect(page.getByTestId("browser-new-tab-input").locator("visible=true")).toHaveValue(TEXT, { timeout: 20_000 });
  });
});
