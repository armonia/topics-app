/**
 * NEWTAB-ARC-01: the first letters typed in a new tab, before its code is here.
 *
 * The panel and the page travel in two chunks. Here they are HELD on purpose,
 * so nothing depends on how fast this machine is: the tab is opened, written
 * in, and only then the code is let through.
 *
 * @covers NEWTAB-ARC-01
 */
import { test, expect, type Page } from "@playwright/test";
import { goToApp } from "./helpers";
import { closeAllBrowserContexts, createTopic, deleteTopic, seedPaneStore } from "./helpers/api-fixtures";
import { hermetic } from "./fixtures/hermetic";

hermetic(test);

const PAGE = "**/assets/NewTabPage-*.js";
const PANEL = "**/assets/RemoteBrowserPanel-*.js";
// Uploaded by the CI as `visual-proof-shots-<shard>`: the design-system gate wants them.
const SHOTS = "test-results/visual-proof";
let blank = "";
let topicId = "";

test.beforeEach(async ({ request }) => {
  blank = `browser:first-keys-${Date.now()}`;
  topicId = (await createTopic(request, `E2E-FirstKeys-${Date.now()}`)).id;
  const openedAt = Date.now();
  await seedPaneStore(request, () => ({
    panes: {
      [topicId]: { id: topicId, type: "chat", title: "First on screen", openedAt },
      [blank]: { id: blank, type: "browser", title: "", openedAt },
    },
    groups: { "group:default": { id: "group:default", paneIds: [topicId, blank], splitRatio: 1, splitAxis: "horizontal" } },
    projects: {},
    groupOrder: ["group:default"],
    closedStack: [],
  }));
});
test.afterEach(async ({ request }) => {
  await closeAllBrowserContexts(request);
  await deleteTopic(request, topicId).catch(() => {});
});

/** Opens the tab with `patterns` held and writes `first` at once, without waiting
 *  for the caret as a person does not; `release` lets the code through. */
async function openHeld(page: Page, patterns: string[], first: string) {
  let release!: () => void;
  const held = new Promise<void>((ok) => { release = ok; });
  let asked = 0;
  for (const p of patterns) await page.route(p, async (route) => { asked += 1; await held; await route.continue(); });
  const sent: string[] = [];
  await page.route("**/api/chat", async (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    sent.push(route.request().postData() ?? "");
  });
  await goToApp(page);
  await expect(page.getByTestId("new-tab-loading"), "another tab is on screen first").toBeHidden();
  await page.locator(`[data-testid^="pane-tab-"][data-pane-id="${blank}"]`).first().click();
  await page.keyboard.type(first);
  const field = page.getByTestId("browser-new-tab-input");
  await expect(page.getByTestId("new-tab-loading")).toBeVisible();
  expect(asked, "the code is really held").toBeGreaterThan(0);
  await expect(field).toBeFocused();
  await expect(field, "not one letter is lost").toHaveValue(first);
  return { field, release, sent };
}
const arrived = async (page: Page) => {
  await expect(page.getByTestId("browser-new-tab")).toBeVisible({ timeout: 15_000 });
  await expect(page.getByTestId("new-tab-loading")).toHaveCount(0);
};

for (const [what, patterns] of [["the page", [PAGE]], ["the panel and the page", [PANEL, PAGE]]] as const) {
  test(`what is typed while ${what} is on its way arrives whole, and Enter starts it once`, async ({ page }) => {
    const { release, sent } = await openHeld(page, [...patterns], "ciao mondoo");
    await page.keyboard.press("Backspace");
    await page.keyboard.press("Shift+Enter");
    // One input event with the whole line, as a paste gives; the real clipboard
    // is the person's, and a local run would overwrite it.
    await page.keyboard.insertText("una riga incollata, intera");
    await page.keyboard.press("Enter");
    await page.keyboard.press("Enter");
    release();
    await expect.poll(() => sent.length, { timeout: 20_000 }).toBe(1);
    expect(sent[0]).toContain("ciao mondo\\nuna riga incollata, intera");
    // The tab has become the chat: there is no field left to start anything from.
    await expect(page.getByTestId("browser-new-tab-input")).toHaveCount(0);
    expect(sent, "a second Enter starts nothing more").toHaveLength(1);
  });
}

test("the page takes the field over where it was: text, selection, picture, and not one pixel lower", async ({ page }) => {
  const { field, release } = await openHeld(page, [PANEL, PAGE], "hello brave world");
  for (let i = 0; i < 6; i++) await page.keyboard.press("ArrowLeft");
  for (let i = 0; i < 5; i++) await page.keyboard.press("Shift+ArrowLeft");
  await field.evaluate((el) => {
    const png = Uint8Array.from(atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="), (c) => c.charCodeAt(0));
    const data = new DataTransfer();
    data.items.add(new File([png], "shot.png", { type: "image/png" }));
    el.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
  });
  const read = async () => ({
    field: await field.boundingBox(),
    project: await page.getByTestId("new-tab-project").boundingBox(),
    ...(await field.evaluate((el) => {
      const f = el as HTMLTextAreaElement;
      return { value: f.value, from: f.selectionStart, to: f.selectionEnd, way: f.selectionDirection, hint: f.placeholder, font: getComputedStyle(f).font };
    })),
  });
  const before = await read();
  expect(before).toMatchObject({ value: "hello brave world", from: 6, to: 11 });
  release();
  await arrived(page);
  await expect(field).toBeFocused();
  expect(await read()).toEqual(before);
  await expect(page.getByTestId("new-tab-images").locator("img")).toHaveCount(1);
  await page.keyboard.type("new");
  await expect(field).toHaveValue("hello new world");
});

test("the line of the keys keeps its place while the page is on its way, and reads no code name", async ({ page }) => {
  const { field, release } = await openHeld(page, [PAGE], "a");
  // Empty again: with words in it the results open between the field and this line.
  await page.keyboard.press("Backspace");
  await expect(field).toHaveValue("");
  const keys = page.getByTestId("new-tab-keys");
  await expect(keys).toBeVisible();
  expect(await keys.textContent()).not.toContain("newTab.");
  const before = await keys.boundingBox();
  release();
  await arrived(page);
  await expect(keys).toContainText("Tab");
  expect(await keys.boundingBox()).toEqual(before);
});

test("a word being composed is not cut", async ({ page }) => {
  const { field, release } = await openHeld(page, [PAGE], "a");
  await field.dispatchEvent("compositionstart");
  await page.keyboard.insertText("にほ");
  const landed = page.waitForResponse(PAGE);
  release();
  // The same module the app asked for: resolved here, it has run there too.
  await page.evaluate((url) => import(url).then(() => undefined), (await landed).url());
  await expect(page.getByTestId("new-tab-loading"), "the field stays until the word is done").toBeVisible();
  await page.keyboard.insertText("ん");
  await field.dispatchEvent("compositionend");
  await arrived(page);
  await expect(field).toHaveValue("aにほん");
  await expect(field).toBeFocused();
});

/** Where the page's room begins: it rises behind the title bar, and rests below it (CHROME-UNDER-01). */
async function roomTop(page: Page, paneTop: number): Promise<number> {
  const bar = page.locator(".pane-chrome-bar");
  const box = (await bar.count()) ? await bar.first().boundingBox() : null;
  return box ? Math.max(paneTop, box.y + box.height) : paneTop;
}

for (const [width, height] of [[1440, 900], [1920, 1080], [3440, 1440]] as const) {
  test(`the page is in the middle of its pane at ${width}x${height}, and typing does not move it`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    const { field, release } = await openHeld(page, [PANEL, PAGE], "a");
    const place = async (pane: string) => {
      const [box, root] = [(await field.boundingBox())!, (await page.getByTestId(pane).boundingBox())!];
      const top = await roomTop(page, root.y);
      const middle = (root.y + root.height - top - 512) / 2;
      return { fromMiddle: Math.round(box.y - top - middle), y: Math.round(box.y), left: Math.round(box.x - root.x) };
    };
    const waiting = await place("new-tab-loading");
    // The field's own padding inside its box is all that is left of the distance.
    expect(waiting.fromMiddle, "from where a page of the usual length is centred").toBeGreaterThanOrEqual(0);
    expect(waiting.fromMiddle).toBeLessThan(20);
    release();
    await arrived(page);
    expect(await place("browser-new-tab"), "the code lands").toEqual(waiting);
    await field.fill("why does the cloud stutter?");
    await expect(page.getByTestId("new-tab-row").first()).toBeVisible();
    expect(await place("browser-new-tab"), "a text is typed").toEqual(waiting);
    await field.fill("");
    await expect(page.getByTestId("new-tab-empty")).toBeVisible();
    expect(await place("browser-new-tab"), "the page is empty").toEqual(waiting);
    await page.screenshot({ path: `${SHOTS}/new-tab-centred-${width}.png` });
  });
}

for (const width of [375, 768]) {
  test(`a narrow pane keeps the field on top, above the keyboard, at ${width}`, async ({ page }) => {
    const { field, release } = await openHeld(page, [PANEL, PAGE], "a");
    release();
    await arrived(page);
    await field.fill("");
    await page.setViewportSize({ width, height: 844 });
    await expect(page.getByTestId("new-tab-empty")).toBeVisible();
    const top = async () => (await field.boundingBox())!.y - await roomTop(page, (await page.getByTestId("browser-new-tab").boundingBox())!.y);
    await expect.poll(top).toBeLessThan(40);
    await page.screenshot({ path: `${SHOTS}/new-tab-centred-${width}.png` });
  });
}
