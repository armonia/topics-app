/**
 * tab-address-field.spec.ts - the address is edited where it is written.
 *
 * The tab becomes the field: one field on screen, whose text has the same x,
 * the same y and the same size as the address it replaces. It widens over the
 * neighbours, which do not move, and never over the column. Measured on the
 * drawn boxes, on the two engines, and photographed light and dark.
 *
 * No page is loaded: the names are reserved (RFC 6761) and the server's browser
 * is never started. The tab knows its address from the store.
 *
 * @covers TABSHEET-01 @covers TABSHEET-04 @covers BROWSER-TAB-ADDRESS-01 @covers TOPIC-BROWSER-02
 */
import { test, expect, type APIRequestContext, type Locator, type Page } from "@playwright/test";
import { goToApp } from "./helpers";
import { createTopic, deleteTopic, waitForTopicVisible } from "./helpers/api-fixtures";
import {
  addressInput, boxOf, browserPane, columnEdge, expectSameText, photos, rowBoxes, seedRow, settledField, tabsAt, written, type SeededPane,
} from "./helpers/tab-address";
import { addressField, tabSheet } from "./helpers/tab-sheet";
import { E2E_BASE } from "./helpers/test-server";
import { hermetic } from "./fixtures/hermetic";

hermetic(test);
test.describe.configure({ timeout: 120_000 });

const URL_FULL = "https://www.negozio.test/listino/primavera";
const URL_SHORT = "negozio.test/listino/primavera";
const FRONT = browserPane("front", "Listino", URL_FULL);
const OTHER = browserPane("other", "Ordini", "https://ordini.test/aperti");
/** Twelve tabs: more than the row can show at their full width. */
const TWELVE = [FRONT, OTHER, ...Array.from({ length: 10 }, (_, i) => browserPane(`n${i}`, `Pagina ${i + 3}`, `https://pagina${i + 3}.test/a`))];

test.beforeEach(async ({ page }) => {
  await page.routeWebSocket(/\/ws\/browser\//, () => {});
  await page.route(/\/api\/browsers\/framable/, (route) => route.fulfill({ json: { framable: false } }));
  // The tabs come from the seed alone.
  await page.addInitScript(() => { try { localStorage.removeItem("pane-store-v2"); } catch { /* about:blank has none */ } });
});

/**
 * Tabs the field covers in part: half a name at its end reads as a mistake. A full strip scrolls (LAYOUT-TABS-02), so of a
 * tab past its ends only what it shows can be covered, and that is what is measured.
 */
const cutTabs = (field: { x: number; width: number }, tabs: Awaited<ReturnType<typeof rowBoxes>>, strip: { x: number; width: number }, own: string) => tabs.filter(([id, left, width]) => {
  const from = Math.max(Number(left), strip.x), to = Math.min(Number(left) + Number(width), strip.x + strip.width), end = field.x + field.width;
  return id !== own && ((from < end - 0.6 && to > end + 0.6) || (from < field.x - 0.6 && to > field.x + 0.6));
}).map(([id]) => id);
/** Where the tabs scroll: nothing of them is drawn outside it. */
const stripOf = (page: Page) => boxOf(page.locator('[data-testid="panel-tab-bar"] [data-tab-list]'));
/** Nothing is drawn around the words: the tab is the field. */
const expectBareWords = async (page: Page) => {
  await expect(addressInput(page)).toBeFocused();
  await expect(addressInput(page)).toHaveCSS("outline-style", "none");
  await expect(addressInput(page)).toHaveCSS("box-shadow", "none");
};

test.describe("tabs at the side: the field is the title", () => {
  test.use({ storageState: tabsAt("side"), viewport: { width: 1440, height: 900 } });

  for (const width of [834, 1440, 3440]) {
    test(`TABSHEET-01b: at ${width} the address becomes a field without moving`, async ({ page, request }) => {
      test.info().annotations.push({ type: "spec", description: "TABSHEET-01" });
      await page.setViewportSize({ width, height: 900 });
      await seedRow(request, [FRONT, OTHER]);
      await goToApp(page);
      const tab = page.locator('[data-testid="cell-title-tab"] [role="tab"]');
      const address = tab.getByTestId("pane-tab-address");
      await expect(address).toHaveText(URL_SHORT, { timeout: 20_000 });
      const before = await written(address);
      const tabBox = await boxOf(tab);
      await photos(page, `title-${width}-rest`);

      await address.click();
      await expect(addressInput(page)).toBeFocused();
      const field = await settledField(addressField(page));
      await expect(addressInput(page)).toHaveValue(URL_SHORT);
      await expect(addressInput(page), "one field on screen").toHaveCount(1);
      await expectSameText(before, addressInput(page), `title at ${width}`);
      expect(Math.abs(field.x - tabBox.x), "the tab widens to the right").toBeLessThanOrEqual(0.5);
      if (width > 834) expect(Math.round(field.width)).toBe(640);
      expect(field.x + field.width, "inside the window").toBeLessThanOrEqual(width);
      await photos(page, `title-${width}-edit`);
    });
  }
});

test.describe("tabs on top: the field is over the row", () => {
  test.use({ storageState: tabsAt("top"), viewport: { width: 1440, height: 900 } });

  /** The row with `active` in front and its pane up: the click asks the pane. */
  async function row(page: Page, request: APIRequestContext, panes: SeededPane[], active: string): Promise<Locator> {
    await seedRow(request, panes, active);
    await goToApp(page);
    const tab = page.locator(`[role="tab"][data-pane-id="${active}"]`);
    // A device with no memory opens on the first tab: another one is chosen, as a person does.
    if (active !== panes[0]!.id) await tab.click({ timeout: 20_000 });
    await expect(tab).toHaveAttribute("data-active", "true", { timeout: 20_000 });
    await expect(page.locator(`[data-browser-pane="${active.slice("browser:".length)}"]`).first()).toBeVisible({ timeout: 30_000 });
    return tab;
  }

  test("TABSHEET-01c: the tab widens over its neighbours, which stay where they are", async ({ page, request }) => {
    test.info().annotations.push({ type: "spec", description: "TABSHEET-01" });
    const tab = await row(page, request, TWELVE, FRONT.id);
    const rest = await rowBoxes(page);
    const tabBox = await boxOf(tab);
    await photos(page, "twelve-1440-rest");
    await tab.getByTestId("pane-tab-label").click();
    const field = await settledField(addressField(page));
    expect(field.width).toBeGreaterThanOrEqual(420);
    expect(cutTabs(field, rest, await stripOf(page), FRONT.id), "no neighbour is cut in two").toEqual([]);
    await expectBareWords(page);
    expect(Math.abs(field.x - tabBox.x)).toBeLessThanOrEqual(0.5);
    expect(await rowBoxes(page), "no neighbour moved").toEqual(rest);
    await photos(page, "twelve-1440-edit");
    await page.keyboard.press("Escape");
    await expect(addressField(page)).toHaveCount(0);
    expect(await rowBoxes(page), "and the tab is back at its width").toEqual(rest);
  });

  for (const width of [834, 1440]) {
    test(`TABSHEET-01d: at ${width} the last tab grows to the left, never over the column`, async ({ page, request }) => {
      test.info().annotations.push({ type: "spec", description: "TABSHEET-01" });
      await page.setViewportSize({ width, height: 900 });
      const tab = await row(page, request, TWELVE, TWELVE[TWELVE.length - 1]!.id);
      const rest = await rowBoxes(page);
      await tab.getByTestId("pane-tab-label").click();
      const field = await settledField(addressField(page));
      expect(field.width, "wide enough to write in").toBeGreaterThanOrEqual(420);
      expect(field.x + field.width, "inside the window").toBeLessThanOrEqual(width);
      expect(field.x, "the column is not covered, nor touched").toBeGreaterThanOrEqual(await columnEdge(page) + 5);
      expect(cutTabs(field, rest, await stripOf(page), TWELVE[TWELVE.length - 1]!.id), "no neighbour is cut in two").toEqual([]);
      expect(await rowBoxes(page), "no neighbour moved").toEqual(rest);
      await photos(page, `last-${width}-edit`);
    });
  }

  test("TABSHEET-01e: the keyboard, the suggestions, and Esc that gives everything back", async ({ page, request }) => {
    test.info().annotations.push({ type: "spec", description: "TABSHEET-01" });
    const tab = await row(page, request, [FRONT, OTHER], FRONT.id);
    // Enter on the tab is the click.
    await tab.focus();
    await page.keyboard.press("Enter");
    await expect(addressInput(page)).toBeFocused();
    expect(await addressInput(page).evaluate((el) => {
      const i = el as HTMLInputElement;
      return i.value.length > 0 && i.selectionStart === 0 && i.selectionEnd === i.value.length;
    }), "all selected").toBe(true);
    // A field inside a role="tab" is not one for a screen reader.
    expect(await addressInput(page).evaluate((el) => el.closest('[role="tab"]') === null)).toBe(true);
    await expect(addressInput(page)).toHaveRole("combobox");

    // What is typed filters the rows, and the first one is what was typed.
    await page.keyboard.type("negozio.test/resi");
    const first = page.getByTestId("tab-address-suggestions").getByRole("option").first();
    await expect(first).toHaveAttribute("aria-selected", "true");
    await expect(first).toContainText("negozio.test/resi");
    await photos(page, "suggestions-1440");

    // Esc: nothing went anywhere, and the focus is on the tab again.
    await page.keyboard.press("Escape");
    await expect(addressField(page)).toHaveCount(0);
    await expect(tab.getByTestId("pane-tab-address")).toHaveText(URL_SHORT);
    await expect(tab).toBeFocused();

    // Enter goes, and the tab writes where it went.
    await page.keyboard.press("Enter");
    await expect(addressInput(page)).toBeFocused();
    await page.keyboard.type("https://resi.test/oggi");
    await page.keyboard.press("Enter");
    await expect(addressField(page)).toHaveCount(0);
    await expect(tab.getByTestId("pane-tab-address")).toHaveText("resi.test/oggi", { timeout: 20_000 });

    // Shift+F10 is the other door, without the field.
    await tab.focus();
    await page.keyboard.press("Shift+F10");
    await expect(tabSheet(page)).toBeVisible();
    await expect(addressInput(page)).toHaveCount(0);
  });

  test("TABSHEET-01f: all of the address copied is the whole address, a part of it is that part", async ({ page, request }) => {
    test.info().annotations.push({ type: "spec", description: "TABSHEET-01" });
    const tab = await row(page, request, [FRONT, OTHER], FRONT.id);
    await tab.getByTestId("pane-tab-label").click();
    await expect(addressInput(page)).toBeFocused();
    const copy = (from: number, to: number) => addressInput(page).evaluate((el, [a, b]) => {
      (el as HTMLInputElement).setSelectionRange(a!, b!);
      const event = new ClipboardEvent("copy", { bubbles: true, cancelable: true, clipboardData: new DataTransfer() });
      el.dispatchEvent(event);
      return { ours: event.defaultPrevented, text: event.clipboardData?.getData("text/plain") };
    }, [from, to]);
    expect(await copy(0, URL_SHORT.length)).toEqual({ ours: true, text: URL_FULL });
    expect((await copy(0, 7)).ours, "a part is copied by the browser as it is").toBe(false);
  });

  test("TABSHEET-01k: a page slow to answer does not take the caret from the address being written", async ({ page, request }) => {
    test.info().annotations.push({ type: "spec", description: "TABSHEET-01" });
    // A pane waits 700 ms for its page, then offers a field of its own. That wait
    // is held until the address is open, as on a machine that starts slowly.
    await page.addInitScript(() => {
      const wait = window.setTimeout.bind(window);
      const held: Array<() => void> = [];
      window.setTimeout = ((fn: () => void, ms?: number, ...rest: unknown[]) =>
        (ms === 700 ? (held.push(fn), 0) : wait(fn, ms, ...rest))) as typeof window.setTimeout;
      (window as unknown as { __graceOver: () => void }).__graceOver = () => { for (const fn of held.splice(0)) fn(); };
    });
    // Private: the server's browser refuses it, so nothing else fills the pane.
    const front = browserPane("front", "Magazzino", "http://192.168.1.50/scaffali");
    const tab = await row(page, request, [front, OTHER], front.id);
    await tab.getByTestId("pane-tab-label").click();
    await expect(addressInput(page)).toBeFocused();
    await expect(page.getByTestId("browser-new-tab-input"), "still waiting").toHaveCount(0);
    await page.evaluate(() => (window as unknown as { __graceOver: () => void }).__graceOver());
    await expect(page.getByTestId("browser-new-tab-input")).toBeVisible({ timeout: 20_000 });
    await expect(addressInput(page), "the caret stays where the person writes").toBeFocused();
    await page.keyboard.type("negozio.test");
    await expect(addressInput(page)).toHaveValue("negozio.test");
  });

  test("TABSHEET-01g: a drag is not a click, and a double click on the address is not a rename", async ({ page, request }) => {
    test.info().annotations.push({ type: "spec", description: "TABSHEET-01" });
    const tab = await row(page, request, [FRONT, OTHER], FRONT.id);
    const at = await boxOf(tab.getByTestId("pane-tab-label"));
    const y = at.y + at.height / 2;
    // The field is born on the release: pressed, there is none yet.
    await page.mouse.move(at.x + 6, y);
    await page.mouse.down();
    await expect(addressField(page)).toHaveCount(0);
    await page.mouse.move(at.x + 12, y);
    await page.mouse.move(at.x + 40, y, { steps: 6 });
    await page.mouse.up();
    // Long enough for a field that was coming to be drawn.
    await page.evaluate(() => new Promise((done) => setTimeout(done, 400)));
    await expect(addressField(page), "beyond 4 px it is a drag").toHaveCount(0);

    await tab.getByTestId("pane-tab-label").dblclick();
    await expect(addressInput(page)).toBeFocused();
    await expect(tab.locator("input"), "the name is not being renamed").toHaveCount(0);
    await expect(tabSheet(page)).toHaveCount(0);
  });
});

test.describe("the topic's small window", () => {
  test.use({ viewport: { width: 1440, height: 900 } });
  let topicId = "";
  test.afterEach(async ({ request }) => { if (topicId) await deleteTopic(request, topicId).catch(() => {}); });

  test("TOPIC-BROWSER-02c: the tab widens over the window's other pages, never over its buttons", async ({ page, request }) => {
    test.info().annotations.push({ type: "spec", description: "TOPIC-BROWSER-02" });
    const topic = await createTopic(request, `E2E-FIELD-WIN-${Date.now()}`);
    topicId = topic.id;
    const [one, two] = [`field-win-a-${Date.now()}`, `field-win-b-${Date.now()}`];
    await seedRow(request, [{ id: topic.id, type: "chat", topicId: topic.id, title: "Chat" }]);
    const res = await request.put(`${E2E_BASE}/api/ui-state/topic-browser:${topic.id}`, {
      data: {
        mode: "min", minPos: { right: 24, bottom: 24 }, expandedWidth: null,
        tabs: [
          { contextId: one, url: URL_FULL, title: "Listino", openedBy: "user" },
          { contextId: two, url: "https://ordini.test/aperti", title: "Ordini", openedBy: "user" },
        ],
        activeContextId: one, promoted: [],
      },
      ignoreHTTPSErrors: true,
    });
    expect(res.ok()).toBeTruthy();
    await goToApp(page);
    await waitForTopicVisible(page, topic.id);
    await page.locator(`[data-pane-id="${topic.id}"]`).first().click();
    const win = page.getByTestId("topic-browser-window");
    await expect(win).toBeVisible({ timeout: 15_000 });
    // The window stands on the composer, and moves up when that one is drawn.
    await expect(page.getByTestId("chat-message-input").filter({ visible: true })).toBeVisible({ timeout: 15_000 });
    await settledField(win);
    const tab = win.locator(`[data-testid="topic-browser-tab"][data-context-id="${one}"]`);
    const before = await written(tab.getByTestId("topic-browser-tab-label"));
    const tabBox = await boxOf(tab);
    await tab.click();
    await expect(addressInput(page)).toBeFocused();
    const field = await settledField(addressField(page));
    await expectSameText(before, addressInput(page), "window");
    expect(field.width).toBeGreaterThan(tabBox.width);
    const button = await boxOf(win.getByTestId("topic-browser-open-as-tab"));
    expect(field.x + field.width, "the window's buttons stay free").toBeLessThanOrEqual(button.x);
    await photos(page, "window-1440-edit");
  });
});

test.describe("on a phone", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });

  test("TABSHEET-04b: a tap on the title edits the address in that row, and the words do not move", async ({ page, request }) => {
    test.info().annotations.push({ type: "spec", description: "TABSHEET-04" });
    await seedRow(request, [FRONT, OTHER]);
    await goToApp(page);
    // The phone opens on the list: the page is chosen from it.
    const drawer = page.locator('[data-sidebar][data-drawer="open"]');
    const listed = drawer.getByText("Listino", { exact: true }).first();
    await expect(listed).toBeVisible({ timeout: 30_000 });
    await listed.click();
    const title = page.getByTestId("mobile-pane-title");
    await expect(title).toBeVisible({ timeout: 30_000 });
    // The list has to be out of the way before anything is measured.
    await expect(drawer).toHaveCount(0);
    const before = await written(title.getByTestId("mobile-pane-title-text"));
    await photos(page, "phone-390-rest");
    await title.tap();
    await expect(addressInput(page)).toBeFocused();
    const field = await settledField(addressField(page));
    await expect(addressInput(page)).toHaveValue(URL_SHORT);
    await expectSameText(before, addressInput(page), "phone");
    await expectBareWords(page);
    // The row keeps its colour: a sheet's grey there began in the middle of it.
    expect(await addressInput(page).evaluate((el) => {
      const probe = document.body.appendChild(document.createElement("i"));
      probe.style.color = "var(--bg)";
      const own = getComputedStyle(probe).color;
      probe.remove();
      return getComputedStyle(el.parentElement!).backgroundColor === own;
    }), "the title row's own colour").toBe(true);
    // iOS zooms the page on a field declared smaller than this.
    expect(await addressInput(page).evaluate((el) => Number.parseFloat(getComputedStyle(el).fontSize))).toBeGreaterThanOrEqual(16);
    expect(field.x + field.width, "to the end of the row").toBeGreaterThanOrEqual(390 - 16);
    expect(field.x + field.width).toBeLessThanOrEqual(390);
    // The suggestions take the whole screen's width; the row's own buttons stay in view and in use.
    await addressInput(page).fill("listino");
    await expect(page.getByTestId("tab-address-suggestions")).toBeVisible();
    const list = (await page.getByTestId("tab-address-suggestions").boundingBox())!;
    expect(list.x).toBeLessThanOrEqual(1);
    expect(list.width).toBeGreaterThanOrEqual(388);
    await photos(page, "phone-390-edit");
    await addressField(page).getByRole("button", { name: "Chiudi" }).tap();
    await expect(addressField(page)).toHaveCount(0);
  });
});
