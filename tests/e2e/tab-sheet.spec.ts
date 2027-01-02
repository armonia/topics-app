/**
 * tab-sheet.spec.ts — a tab has ONE command surface, and it is the tab itself.
 *
 * What this file defends is the change `tab-menu-unico`: the right click on a
 * tab used to open a dropdown of seventeen flat rows, while a click on an
 * active browser tab opened a second surface (the sheet) with twenty-two more,
 * one command twice under two names and each surface missing half of the
 * other. Now every door to the commands opens the same sheet, grown out of the
 * tab, in one shape for every kind: a strip of icons, its rows, «This tab» and
 * Close (the kinds one by one: `tab-kind-menus.spec.ts`). The address has a door of its
 * own, the click, and is edited on the tab: `tab-address-field.spec.ts`.
 *
 * The browser panes never load their page: the server's headless browser is
 * the external boundary, and its socket is routed nowhere (`noServerBrowser`).
 * What is under test is the tab and its sheet, which the pane feeds from the
 * address it knows.
 *
 * @covers TABSHEET-01 @covers TABSHEET-02 @covers TABSHEET-03 @covers TABSHEET-04 @covers TOPIC-BROWSER-02 @covers CTXMENU-01 @covers LAYOUT-02
 */
import { test, expect, type Page, type Locator, type APIRequestContext } from "@playwright/test";
import { goToApp } from "./helpers";
import { copied, recordClipboard } from "./helpers/recorded-clipboard";
import { E2E_BASE } from "./helpers/test-server";
import { createTopic, deleteTopic, seedPaneStore, waitForTopicVisible } from "./helpers/api-fixtures";
import { longPress } from "./helpers/long-press";
import { addressField, findInTabSheet, LEVELS, openSheetLevel, openTabSheet, revealInTabSheet, tabSheet } from "./helpers/tab-sheet";
import { hermetic } from "./fixtures/hermetic";

hermetic(test);

/**
 * THE PAGE'S HEADLESS BROWSER IS THE EXTERNAL BOUNDARY, and it is not started:
 * the pane's socket to the server's browser goes nowhere, so the server never
 * launches one. The tab and its sheet do not need the page to be loaded: the
 * pane publishes its chrome from the address it knows.
 */
async function noServerBrowser(page: Page): Promise<void> {
  await page.routeWebSocket(/\/ws\/browser\//, () => {});
}

/**
 * Hold `selector` down with a finger. WebKit on the desktop has no `Touch`
 * constructor, so there the same sheet is asked for with the other gesture the
 * requirement names, the right click; the long press itself is measured on the
 * engines that can synthesize one (the `chromium` project runs this spec too).
 */
async function holdOrRightClick(page: Page, selector: string, until: Locator): Promise<void> {
  const canTouch = await page.evaluate(() => {
    try { return !!new Touch({ identifier: 0, target: document.body, clientX: 0, clientY: 0 }); } catch { return false; }
  });
  if (canTouch) {
    await longPress(page, selector, { until });
    return;
  }
  test.info().annotations.push({ type: "gesture", description: "right click: this engine cannot build a Touch" });
  await page.locator(selector).first().click({ button: "right" });
  await expect(until).toBeVisible();
}

/**
 * Hold `target` down for `ms` with a touch WebKit on the desktop can build: it
 * has no `Touch` constructor, but React's `onTouchStart` only reads the event's
 * `touches`, so a plain event that carries them walks the same path. Used to
 * ask whether a long press INSIDE an open sheet reaches a surface it must not.
 */
async function holdInside(target: Locator, ms = 900): Promise<void> {
  await target.evaluate(async (el, hold) => {
    const r = el.getBoundingClientRect();
    const point = { clientX: r.left + 10, clientY: r.top + r.height / 2, identifier: 1, target: el };
    const fire = (type: string, touches: unknown[]) => {
      const e = new Event(type, { bubbles: true, cancelable: true });
      Object.defineProperty(e, "touches", { value: touches });
      Object.defineProperty(e, "targetTouches", { value: touches });
      Object.defineProperty(e, "changedTouches", { value: [point] });
      el.dispatchEvent(e);
    };
    fire("touchstart", [point]);
    await new Promise((done) => setTimeout(done, hold));
    fire("touchend", []);
  }, ms);
}

/** Two chats and a browser pane on `url`, in one group, the browser in front
 *  unless `activePaneId` says otherwise. */
async function seedBar(request: APIRequestContext, chatA: string, chatB: string, browserId: string, url: string, activePaneId?: string): Promise<void> {
  const openedAt = Date.now();
  await seedPaneStore(request, () => ({
    panes: {
      [chatA]: { id: chatA, type: "chat", topicId: chatA, title: "Chat A", openedAt },
      [chatB]: { id: chatB, type: "chat", topicId: chatB, title: "Chat B", openedAt },
      [browserId]: { id: browserId, type: "browser", url, openedAt },
    },
    groups: {
      "group:default": {
        id: "group:default", paneIds: [chatA, chatB, browserId], splitRatio: 1, splitAxis: "horizontal",
        ...(activePaneId ? { activePaneId } : {}),
      },
    },
    projects: {},
    groupOrder: ["group:default"],
    closedStack: [],
  }));
}

/** The rows of the first level, as a person counts them: a strip of icons is one. */
async function firstLevelRows(page: Page): Promise<string[]> {
  return page.getByTestId("tab-sheet-commands").evaluate((list) =>
    Array.from(list.querySelectorAll(':scope > [role="menuitem"], :scope > [data-testid="tab-sheet-strip-gestures"], :scope > [data-testid="browser-tab-page"]'))
      .map((el) => (el.getAttribute("data-testid") ?? el.textContent ?? "").trim()),
  );
}

/** Two animation frames: long enough for a request that was going to reopen it. */
async function nextFrames(page: Page): Promise<void> {
  await page.evaluate(() => new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r()))));
}

test.describe("TABSHEET: the tab is the command surface", () => {
  test.describe.configure({ timeout: 120_000 });

  const topics: string[] = [];

  test.afterAll(async ({ request }) => {
    for (const id of topics) await deleteTopic(request, id).catch(() => {});
  });

  async function scene(page: Page, request: APIRequestContext, tag: string) {
    const a = await createTopic(request, `E2E-TABSHEET-A-${tag}-${Date.now()}`);
    const b = await createTopic(request, `E2E-TABSHEET-B-${tag}-${Date.now()}`);
    topics.push(a.id, b.id);
    const browserId = `browser:tabsheet-${tag}-${Date.now()}`;
    // A reserved name (RFC 6761): the page is never fetched, from anywhere.
    const url = "http://tabsheet.test/a";
    await seedBar(request, a.id, b.id, browserId, url);
    await noServerBrowser(page);
    await goToApp(page);
    await waitForTopicVisible(page, a.id);
    const browserTab = page.locator(`[data-testid="pane-tab-${browserId}"]`);
    const chatTab = page.locator(`[data-testid="pane-tab-${a.id}"]`);
    const otherChatTab = page.locator(`[data-testid="pane-tab-${b.id}"]`);
    await expect(browserTab).toBeVisible({ timeout: 30_000 });
    await browserTab.click();
    // On a tab already in front that click edits its address: closed first.
    await page.keyboard.press("Escape");
    await expect(tabSheet(page)).toHaveCount(0);
    await expect(addressField(page)).toHaveCount(0);
    return { browserTab, chatTab, otherChatTab, browserId, chatId: a.id };
  }

  test("TABSHEET-01: right click, click and the door that closes, on one surface grown out of the tab", async ({ page, request }) => {
    test.info().annotations.push({ type: "spec", description: "TABSHEET-01" });
    const { browserTab, chatTab } = await scene(page, request, "01");
    const sheet = tabSheet(page);
    const address = page.getByTestId("browser-tab-address-input");

    // 1. THE RIGHT CLICK OPENS THE SHEET, from the commands door: the focus on
    //    the first icon that can be used, no address field in it (there is one, and it is the tab),
    //    no suggestion, and no cursor menu anywhere.
    await browserTab.click({ button: "right" });
    await expect(sheet).toBeVisible();
    await expect(sheet).toHaveAttribute("data-door", "commands");
    await expect(sheet).toHaveAttribute("data-pane-type", "browser");
    await expect(page.locator('[role="menu"]:not([data-testid="tab-sheet-commands"])'), "no cursor menu").toHaveCount(0);
    // Counted, not named: Back lights up when the page says it has a history.
    await expect(page.locator('[data-testid="tab-sheet-strip-gestures"] [role="menuitem"]:focus')).toHaveCount(1);
    await expect(address, "the commands have no address field").toHaveCount(0);
    await expect(page.getByTestId("tab-address-suggestions")).toHaveCount(0);

    // 2. ONE SURFACE: the tab says so, the sheet starts on its bottom edge and
    //    on its left edge, and the two are painted with the same fill.
    await expect(browserTab).toHaveAttribute("data-sheet-open", "");
    const tabBox = (await browserTab.boundingBox())!;
    const sheetBox = (await sheet.boundingBox())!;
    expect(Math.abs(sheetBox.y - (tabBox.y + tabBox.height)), "the sheet starts on the tab's bottom edge").toBeLessThanOrEqual(1);
    expect(Math.abs(sheetBox.x - tabBox.x), "the sheet starts on the tab's left edge").toBeLessThanOrEqual(1);
    const fills = await page.evaluate(([tabSel]) => {
      const tab = document.querySelector(tabSel)!;
      const panel = document.querySelector('[data-testid="tab-sheet"]')!;
      return { tab: getComputedStyle(tab).backgroundColor, sheet: getComputedStyle(panel).backgroundColor };
    }, [`[data-testid="${await browserTab.getAttribute("data-testid")}"]`]);
    expect(fills.tab, "the tab and the sheet share the fill").toBe(fills.sheet);
    // ...in the dark theme too: the fill is the sheet's token, not a colour.
    await page.emulateMedia({ colorScheme: "dark" });
    await expect.poll(() => page.evaluate(() => document.documentElement.classList.contains("dark"))).toBe(true);
    const dark = await page.evaluate(([tabSel]) => {
      const tab = document.querySelector(tabSel)!;
      const panel = document.querySelector('[data-testid="tab-sheet"]')!;
      return { tab: getComputedStyle(tab).backgroundColor, sheet: getComputedStyle(panel).backgroundColor };
    }, [`[data-testid="${await browserTab.getAttribute("data-testid")}"]`]);
    expect(dark.tab, "dark: the tab and the sheet share the fill").toBe(dark.sheet);
    expect(dark.sheet, "dark: the fill changed with the theme").not.toBe(fills.sheet);
    await page.emulateMedia({ colorScheme: "light" });

    // 3. THE DOOR CLOSES: a right click on the same tab closes it, for good.
    await browserTab.click({ button: "right" });
    await expect(sheet).toHaveCount(0);
    await nextFrames(page);
    await expect(sheet, "the same gesture does not reopen it").toHaveCount(0);
    await expect(browserTab).not.toHaveAttribute("data-sheet-open", "");

    // 4. ANOTHER TAB: only its sheet is open.
    await browserTab.click({ button: "right" });
    await expect(sheet).toHaveAttribute("data-pane-type", "browser");
    await chatTab.click({ button: "right" });
    await expect(sheet).toHaveCount(1);
    await expect(sheet).toHaveAttribute("data-pane-type", "chat");
    await expect(page.getByTestId("tab-sheet-title"), "the name is on the tab, and not said again").toHaveCount(0);

    // 5. Esc closes it and the focus goes back to the tab.
    await page.keyboard.press("Escape");
    await expect(sheet).toHaveCount(0);
    await expect(chatTab).toBeFocused();

    // 6. A CLICK ON THE ACTIVE BROWSER TAB is the other door: the address,
    //    focused and all selected, and no command with it.
    await browserTab.getByTestId("pane-tab-label").click();
    await expect(addressField(page)).toBeVisible();
    await expect(address).toBeFocused();
    const allSelected = await address.evaluate((el) => {
      const i = el as HTMLInputElement;
      return i.value.length > 0 && i.selectionStart === 0 && i.selectionEnd === i.value.length;
    });
    expect(allSelected, "the whole address is selected").toBe(true);
    await expect(sheet, "never the two together").toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(addressField(page)).toHaveCount(0);
  });

  test("TABSHEET-02: the first level reads at a glance, the levels open beside it, and all of it by keyboard", async ({ page, request }) => {
    test.info().annotations.push({ type: "spec", description: "TABSHEET-02" });
    const { browserTab, chatTab } = await scene(page, request, "02");
    const sheet = tabSheet(page);

    // 1. THE FIRST LEVEL of a browser tab: the strip on top, at most
    //    eleven rows, the levels in their fixed order, «This tab» and Close at
    //    the end. A level that is drawn holds two rows or more (one row goes
    //    up, none is not drawn), or one that destroys something.
    await openTabSheet(page, browserTab);
    const rows = await firstLevelRows(page);
    expect(rows.length, `first level: ${rows.join(" | ")}`).toBeLessThanOrEqual(11);
    // Zoom and device are the desktop shell's: `tab-kind-menus.spec.ts` has them.
    expect(rows[0], "the gestures").toBe("tab-sheet-strip-gestures");
    expect(rows, "a page drawn by the server has neither zoom nor device").not.toContain("browser-tab-page");
    expect(rows.slice(-2), "«This tab» and Close at the end").toEqual(["tab-sheet-level-this-tab", "tab-sheet-close"]);
    const levels = LEVELS.filter((id) => rows.includes(`tab-sheet-level-${id}`));
    expect(levels.map((id) => rows.indexOf(`tab-sheet-level-${id}`)), "the levels keep their order")
      .toEqual(levels.map((id) => rows.indexOf(`tab-sheet-level-${id}`)).sort((x, y) => x - y));
    for (const id of levels) {
      const panel = await openSheetLevel(page, id);
      // The level opens BESIDE its row, not in place of the sheet.
      const rowBox = (await page.getByTestId(`tab-sheet-level-${id}`).boundingBox())!;
      const panelBox = (await panel.boundingBox())!;
      expect(panelBox.x >= rowBox.x + rowBox.width - 2 || panelBox.x + panelBox.width <= rowBox.x + 2, `${id} opens beside its row`).toBe(true);
      const count = await panel.locator('[role="menuitem"], [data-testid^="browser-tab-"]').count();
      const destroys = await panel.getByTestId("browser-tab-forget-site").count();
      expect(count, `the ${id} level has two rows or more, or one that destroys`).toBeGreaterThanOrEqual(destroys ? 1 : 2);
      await expect(sheet, "a level open does not close the sheet").toBeVisible();
    }
    await page.keyboard.press("Escape");
    await page.keyboard.press("Escape");
    await expect(sheet).toHaveCount(0);

    // 3. ALL OF IT BY KEYBOARD, on a chat tab: Shift+F10, the arrows down to
    //    «This tab», the right arrow into it, Esc one level per press.
    // The pointer is parked away from where the panels open: a level that
    // appears under a resting mouse opens by hover, and this part is about
    // the keyboard alone.
    await page.mouse.move(2, 790);
    await chatTab.focus();
    await page.keyboard.press("Shift+F10");
    await expect(sheet).toBeVisible();
    const thisTabRow = page.getByTestId("tab-sheet-level-this-tab");
    for (let i = 0; i < 12; i++) {
      if (await thisTabRow.evaluate((el) => el === document.activeElement)) break;
      await page.keyboard.press("ArrowDown");
    }
    await expect(thisTabRow).toBeFocused();
    await page.keyboard.press("ArrowRight");
    const thisTabLevel = page.getByTestId("tab-sheet-level-this-tab-menu");
    await expect(thisTabLevel).toBeVisible();
    await expect(thisTabLevel.locator('[role="menuitem"]').first(), "the focus is on the level's first row").toBeFocused();
    await page.keyboard.press("Escape");
    await expect(thisTabLevel).toHaveCount(0);
    await expect(sheet).toBeVisible();
    await expect(thisTabRow).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(sheet).toHaveCount(0);
    await expect(chatTab).toBeFocused();
  });

  test("TABSHEET-03: every command has one place, and Close closes now", async ({ page, request }) => {
    test.info().annotations.push({ type: "spec", description: "TABSHEET-03" });
    const { browserTab, otherChatTab } = await scene(page, request, "03");
    const sheet = tabSheet(page);

    // 1. NOTHING IS LOST on a browser tab, one level at a time.
    await openTabSheet(page, browserTab);
    for (const id of ["browser-tab-back", "browser-tab-forward", "tab-sheet-reload", "browser-tab-copy-url", "tab-menu-find", "tab-sheet-close"]) {
      await expect(sheet.getByTestId(id), id).toHaveCount(1);
    }
    // ...the page address is copied by ONE row, the copy icon.
    await expect(page.getByText(/Copia URL della pagina|Copy page URL/)).toHaveCount(0);
    const thisTab = await openSheetLevel(page, "this-tab");
    for (const id of [
      "tab-sheet-rename", "tab-menu-pin-tab", "tab-sheet-copy-link", "tab-sheet-split-left", "tab-sheet-split-right",
      "tab-sheet-split-up", "tab-sheet-split-down", "tab-sheet-level-move-to-group", "tab-sheet-close-others",
    ]) await expect(thisTab.getByTestId(id), id).toHaveCount(1);
    // ...and a command is in ONE place: none of the two levels repeats another.
    const commands = await page.locator('[data-testid="tab-sheet"] [role="menuitem"][data-testid], [data-testid="tab-sheet-level-this-tab-menu"] [role="menuitem"][data-testid]')
      .evaluateAll((all) => all.map((el) => el.getAttribute("data-testid")));
    expect(commands.filter((id, i) => commands.indexOf(id) !== i), "drawn twice").toEqual([]);
    // ...and no close with a countdown anywhere in the sheet.
    await expect(page.getByText(/conto alla rovescia|countdown/i)).toHaveCount(0);
    await page.keyboard.press("Escape");
    await page.keyboard.press("Escape");
    await expect(sheet).toHaveCount(0);

    // 2. CLOSE CLOSES NOW: the tab goes without a countdown, the sheet with it.
    await openTabSheet(page, otherChatTab);
    await sheet.getByTestId("tab-sheet-close").click();
    await expect(otherChatTab).toHaveCount(0);
    await expect(sheet).toHaveCount(0);
  });

  test("nothing is lost (TABSHEET-03): a browser tab never brought to the front still copies its address", async ({ page, request }) => {
    const a = await createTopic(request, `E2E-TABSHEET-A-cold-${Date.now()}`);
    const b = await createTopic(request, `E2E-TABSHEET-B-cold-${Date.now()}`);
    topics.push(a.id, b.id);
    const browserId = `browser:tabsheet-cold-${Date.now()}`;
    // The chat is in front: the browser pane is never mounted, so it never
    // publishes its chrome. The address is still known (the store has it).
    await seedBar(request, a.id, b.id, browserId, "http://tabsheet.test/a", a.id);
    await noServerBrowser(page);
    await recordClipboard(page);
    await goToApp(page);
    await waitForTopicVisible(page, a.id);
    const browserTab = page.locator(`[data-testid="pane-tab-${browserId}"]`);
    await expect(browserTab).toBeVisible({ timeout: 30_000 });
    await expect(page.locator(`[data-browser-pane="${browserId}"]`), "the browser pane was never mounted").toHaveCount(0);

    const sheet = await openTabSheet(page, browserTab);
    await expect(sheet).toHaveAttribute("data-pane-type", "browser");
    await sheet.getByTestId("browser-tab-copy-url").click();
    await expect.poll(() => copied(page), { message: "the copy icon copies the page address" }).toEqual(["http://tabsheet.test/a"]);
  });

  test("one surface (TABSHEET-01): with a level open, a command of the strip on top still runs", async ({ page, request }) => {
    await recordClipboard(page);
    const { browserTab } = await scene(page, request, "header");
    const sheet = tabSheet(page);

    // Copy, with «This tab» open: the address reaches the clipboard.
    await openTabSheet(page, browserTab);
    await openSheetLevel(page, "this-tab");
    await sheet.getByTestId("browser-tab-copy-url").click();
    await expect.poll(() => copied(page), { message: "Copy ran with a level open" }).toEqual(["http://tabsheet.test/a"]);

    // Reload, with «This tab» open: the command runs, and an action
    // closes the sheet, as it does with no level open.
    await openSheetLevel(page, "this-tab");
    await sheet.getByTestId("tab-sheet-reload").click();
    await expect(sheet, "Reload ran and closed the sheet").toHaveCount(0);
  });

  test("the sheet carries out its command: «This tab» splits a browser tab, the icon renames a chat", async ({ page, request }) => {
    const { browserTab, chatTab, chatId } = await scene(page, request, "levels");
    const sheet = tabSheet(page);
    const cellsBefore = await page.locator('[data-testid="panel-tab-bar"]').count();

    // Right click on the browser tab, «This tab», Split right: a new cell.
    await openTabSheet(page, browserTab);
    const thisTab = await openSheetLevel(page, "this-tab");
    await thisTab.getByTestId("tab-sheet-split-right").click();
    await expect(sheet, "an action closes the sheet").toHaveCount(0);
    await expect.poll(() => page.locator('[data-testid="panel-tab-bar"]').count(), { timeout: 10_000 }).toBeGreaterThan(cellsBefore);

    // The same tab clicked: the address, selected.
    await browserTab.getByTestId("pane-tab-label").click();
    await expect(page.getByTestId("browser-tab-address-input")).toBeFocused();
    await expect(sheet).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(addressField(page)).toHaveCount(0);

    // Right click on the chat, the Rename icon: the new name is on the tab.
    const name = `Rinominata ${Date.now()}`;
    await openTabSheet(page, chatTab);
    await sheet.getByTestId("tab-sheet-strip-gestures").getByTestId("tab-sheet-rename").click();
    // The field opens on the tab, and the sheet is gone (LAYOUT-TITLE-03).
    await expect(sheet).toHaveCount(0);
    const field = page.locator(`[data-testid="pane-tab-${chatId}"]`).getByTestId("rename-field");
    await expect(field).toBeFocused();
    await field.fill(name);
    await field.press("Enter");
    await expect(page.locator(`[data-testid="pane-tab-${chatId}"]`)).toContainText(name, { timeout: 10_000 });
  });

  test("a row arriving under a resting pointer does not swap the level a click opened (TABSHEET-02)", async ({ page, request }) => {
    const { chatTab } = await scene(page, request, "slide");
    await openTabSheet(page, chatTab);
    // The click leaves the pointer resting on the «This tab» row.
    const thisTab = await openSheetLevel(page, "this-tab");
    const arrived = page.getByTestId("tab-sheet-level-move-chat");
    await arrived.evaluate((row) => row.addEventListener("pointerenter", () => { row.dataset.entered = "1"; }, { once: true }));
    // Installed before the slide, so a hover-open timer armed by it is on this
    // clock: running it forward proves nothing was armed, without a sleep.
    await page.clock.install();
    // The rows slide down by one, as when the browser pane publishes one late.
    await page.getByTestId("tab-sheet-commands").evaluate((list) => {
      const late = document.createElement("div");
      late.style.height = `${list.querySelector<HTMLElement>('[data-testid="tab-sheet-level-this-tab"]')!.offsetHeight}px`;
      list.prepend(late);
    });
    await expect(arrived, "the engine put the row above under the still pointer").toHaveAttribute("data-entered", "1");
    await page.clock.runFor(500);
    await nextFrames(page);
    await expect(page.getByTestId("tab-sheet-level-move-chat-menu"), "no gesture, no new level").toHaveCount(0);
    await expect(thisTab).toBeVisible();
  });

  test("in English nothing in the sheet is Italian", async ({ page, request }) => {
    await page.request.put(`${E2E_BASE}/api/ui-state/settings`, { data: { language: "en" } });
    await page.addInitScript(() => {
      const KEY = "app-settings";
      let cur: Record<string, unknown> = {};
      try { cur = JSON.parse(localStorage.getItem(KEY) ?? "{}") as Record<string, unknown>; } catch { /* empty */ }
      localStorage.setItem(KEY, JSON.stringify({ ...cur, language: "en" }));
    });
    try {
      const { chatTab } = await scene(page, request, "en");
      await openTabSheet(page, chatTab);
      const thisTab = await openSheetLevel(page, "this-tab");
      // An icon has no text: its name is what is read, on both levels.
      const icons = (scope: Locator) => scope.locator("[aria-label]").evaluateAll((all) => all.map((el) => el.getAttribute("aria-label")).join("\n"));
      const words = [await tabSheet(page).innerText(), await thisTab.innerText(), await icons(tabSheet(page)), await icons(thisTab)].join("\n");
      expect(words).toMatch(/Rename[\s\S]*Split right/);
      expect(words).not.toMatch(/\b(Questa|Chiudi|Cerca|Fissa|Rinomina|Copia|Disposizione|Impostazioni|Dividi|Sposta|altre)\b/);
      expect(words).toMatch(/Close/);
    } finally {
      await page.request.put(`${E2E_BASE}/api/ui-state/settings`, { data: { language: "it" } });
    }
  });

  test.describe("with a finger", () => {
    test.use({ hasTouch: true });

    test("holding a tab opens the same sheet as the right click", async ({ page, request }) => {
      const { chatId } = await scene(page, request, "touch");
      await holdOrRightClick(page, `[data-testid="pane-tab-${chatId}"]`, tabSheet(page));
      await expect(tabSheet(page)).toHaveAttribute("data-door", "commands");
      await expect(tabSheet(page)).toHaveAttribute("data-pane-type", "chat");
    });
  });
});

test.describe("TABSHEET-04: the topic's window and the phone title open the same sheet", () => {
  test.describe.configure({ timeout: 120_000 });

  let topicId = "";

  test.afterAll(async ({ request }) => {
    if (topicId) await deleteTopic(request, topicId).catch(() => {});
  });

  test("TABSHEET-04: a sheet of the topic's window: Open as tab on the first level, no layout", async ({ page, request }) => {
    test.info().annotations.push({ type: "spec", description: "TABSHEET-04" });
    const topic = await createTopic(request, `E2E-TABSHEET-WIN-${Date.now()}`);
    topicId = topic.id;
    const ctxA = `tabsheet-win-a-${Date.now()}`;
    const ctxB = `tabsheet-win-b-${Date.now()}`;
    await seedPaneStore(request, () => ({
      panes: { [topic.id]: { id: topic.id, type: "chat", topicId: topic.id, title: "Chat", openedAt: Date.now() } },
      groups: { "group:default": { id: "group:default", paneIds: [topic.id], splitRatio: 1, splitAxis: "horizontal" } },
      projects: {}, groupOrder: ["group:default"], closedStack: [],
    }));
    const res = await request.put(`${E2E_BASE}/api/ui-state/topic-browser:${topic.id}`, {
      data: {
        mode: "min", minPos: { right: 24, bottom: 24 }, expandedWidth: null,
        tabs: [
          { contextId: ctxA, url: "http://tabsheet.test/uno", title: "Uno", openedBy: "user" },
          { contextId: ctxB, url: "http://tabsheet.test/due", title: "Due", openedBy: "user" },
        ],
        activeContextId: ctxA, promoted: [],
      },
      ignoreHTTPSErrors: true,
    });
    expect(res.ok()).toBeTruthy();
    await noServerBrowser(page);
    await goToApp(page);
    await waitForTopicVisible(page, topic.id);
    await page.locator(`[data-pane-id="${topic.id}"]`).first().click();
    const win = page.getByTestId("topic-browser-window");
    await expect(win).toBeVisible({ timeout: 15_000 });

    const second = win.locator(`[data-testid="topic-browser-tab"][data-context-id="${ctxB}"]`);
    const sheet = await openTabSheet(page, second);
    await expect(sheet).toHaveAttribute("data-surface", "window");
    await expect(sheet.getByTestId("tab-sheet-open-as-tab")).toBeVisible();
    await expect(page.getByTestId("tab-sheet-level-this-tab")).toHaveCount(0);
    await expect(page.getByTestId("tab-sheet-strip-split"), "no split").toHaveCount(0);
    await expect(sheet.getByTestId("browser-tab-return-to-window")).toHaveCount(0);

    await sheet.getByTestId("tab-sheet-open-as-tab").click();
    await expect(page.locator(`[data-browser-pane="${ctxB}"]`).first()).toBeVisible({ timeout: 15_000 });
    await expect(win.locator('[data-testid="topic-browser-tab"]')).toHaveCount(1);
    await expect(win.locator(`[data-testid="topic-browser-tab"][data-context-id="${ctxA}"]`)).toBeVisible();
  });

  test.describe("the topic's window, with a finger", () => {
    test.use({ viewport: { width: 1280, height: 800 }, hasTouch: true });

    test("the window's address (TABSHEET-04): a finger held inside it does not open the commands", async ({ page, request }) => {
      const topic = await createTopic(request, `E2E-TABSHEET-WINTOUCH-${Date.now()}`);
      topicId = topic.id;
      const ctxA = `tabsheet-wint-a-${Date.now()}`;
      await seedPaneStore(request, () => ({
        panes: { [topic.id]: { id: topic.id, type: "chat", topicId: topic.id, title: "Chat", openedAt: Date.now() } },
        groups: { "group:default": { id: "group:default", paneIds: [topic.id], splitRatio: 1, splitAxis: "horizontal" } },
        projects: {}, groupOrder: ["group:default"], closedStack: [],
      }));
      const res = await request.put(`${E2E_BASE}/api/ui-state/topic-browser:${topic.id}`, {
        data: {
          mode: "min", minPos: { right: 24, bottom: 24 }, expandedWidth: null,
          tabs: [{ contextId: ctxA, url: "http://tabsheet.test/uno", title: "Uno", openedBy: "user" }],
          activeContextId: ctxA, promoted: [],
        },
        ignoreHTTPSErrors: true,
      });
      expect(res.ok()).toBeTruthy();
      await noServerBrowser(page);
      await goToApp(page);
      await waitForTopicVisible(page, topic.id);
      await page.locator(`[data-pane-id="${topic.id}"]`).first().click();
      const win = page.getByTestId("topic-browser-window");
      await expect(win).toBeVisible({ timeout: 15_000 });

      // The active window tab is edited where it is written.
      await win.locator(`[data-testid="topic-browser-tab"][data-context-id="${ctxA}"]`).click();
      const address = addressField(page).getByTestId("browser-tab-address-input");
      await expect(address).toBeFocused();
      await address.fill("typed-by-me");
      await holdInside(address);
      await expect(address, "what was typed is still there").toHaveValue("typed-by-me");
      await expect(tabSheet(page), "the commands did not open").toHaveCount(0);
    });
  });

  test.describe("on a phone", () => {
    test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });

    test("the phone title (TABSHEET-04): a tap edits the address, a finger held inside it opens nothing, and with three tabs Close others is offered", async ({ page, request }) => {
      const a = await createTopic(request, `E2E-TABSHEET-PH3-A-${Date.now()}`);
      const b = await createTopic(request, `E2E-TABSHEET-PH3-B-${Date.now()}`);
      topicId = a.id;
      const browserId = `browser:tabsheet-ph3-${Date.now()}`;
      await seedBar(request, a.id, b.id, browserId, "http://tabsheet.test/a", browserId);
      await noServerBrowser(page);
      await goToApp(page);
      // The phone opens on the list: the browser is chosen from it.
      const drawer = page.locator('[data-sidebar][data-drawer="open"]');
      const row = drawer.getByText("tabsheet.test", { exact: true }).first();
      await expect(row).toBeVisible({ timeout: 30_000 });
      await row.click();
      const title = page.getByTestId("mobile-pane-title");
      await expect(title).toBeVisible({ timeout: 30_000 });
      const sheet = tabSheet(page);

      // 1. A FINGER HELD ON THE ADDRESS (to paste, to move the caret) keeps
      //    what was typed: the hold belongs to the field, not to the title.
      await title.click();
      const address = addressField(page).getByTestId("browser-tab-address-input");
      await expect(address).toBeFocused();
      await address.fill("typed-by-me");
      await holdInside(address);
      await expect(address, "what was typed is still there").toHaveValue("typed-by-me");
      await expect(sheet, "the commands did not open").toHaveCount(0);
      await expect(address).toBeFocused();
      await page.keyboard.press("Escape");
      await expect(addressField(page)).toHaveCount(0);

      // 2. HELD, THE TITLE OPENS THE COMMANDS, with Close others as on every
      //    tab of a group with more than one.
      await holdOrRightClick(page, '[data-testid="mobile-pane-title"]', sheet);
      await expect(sheet).toHaveAttribute("data-surface", "title");
      await expect(sheet).toHaveAttribute("data-pane-type", "browser");
      const closeOthers = await revealInTabSheet(page, "tab-sheet-close-others");
      await expect(closeOthers).toBeVisible();
      await closeOthers.click();
      await expect(sheet).toHaveCount(0);
      await title.click({ button: "right" });
      await expect(tabSheet(page)).toBeVisible();
      // The others leave the row one by one: the command goes with the last.
      await expect(async () => {
        expect(await findInTabSheet(page, "tab-sheet-close-others"), "one tab left: nothing else to close").toBeNull();
      }).toPass({ timeout: 10_000 });
    });

    test("holding the title opens the chat's sheet from the bottom, finger-sized and without layout", async ({ page, request }) => {
      const name = `E2E-TABSHEET-PHONE-${Date.now()}`;
      const topic = await createTopic(request, name);
      topicId = topic.id;
      await seedPaneStore(request, () => ({
        panes: { [topic.id]: { id: topic.id, type: "chat", topicId: topic.id, title: "Chat", openedAt: Date.now() } },
        groups: { "group:default": { id: "group:default", paneIds: [topic.id], splitRatio: 1, splitAxis: "horizontal" } },
        projects: {}, groupOrder: ["group:default"], closedStack: [],
      }));
      await goToApp(page);
      // The phone opens on the list: the chat is chosen from it, as a person does.
      const row = page.getByText(name, { exact: true }).first();
      await expect(row).toBeVisible({ timeout: 30_000 });
      await row.click();
      const title = page.getByTestId("mobile-pane-title");
      await expect(title).toBeVisible({ timeout: 30_000 });
      await holdOrRightClick(page, '[data-testid="mobile-pane-title"]', tabSheet(page));
      const sheet = tabSheet(page);
      await expect(sheet).toHaveAttribute("data-surface", "title");
      const box = (await sheet.boundingBox())!;
      expect(box.width, "full width").toBeGreaterThanOrEqual(389);
      expect(Math.round(box.y + box.height), "from the bottom").toBeGreaterThanOrEqual(843);
      await expect(sheet.getByTestId("tab-sheet-close")).toBeVisible();
      await expect(sheet.getByTestId("tab-sheet-chat-settings")).toBeVisible();
      const strip = sheet.getByTestId("tab-sheet-strip-gestures");
      for (const id of ["tab-sheet-rename", "tab-menu-pin-tab", "tab-sheet-copy-link"]) await expect(strip.getByTestId(id), id).toBeVisible();
      const short = () => sheet.locator('[role="menuitem"]:visible').evaluateAll((rows) =>
        rows.map((r) => ({ name: r.getAttribute("aria-label") ?? (r.textContent ?? "").trim(), w: r.getBoundingClientRect().width, h: r.getBoundingClientRect().height })).filter((r) => r.h < 44 || r.w < 44));
      expect(await short(), "every row and icon is at least 44 px").toEqual([]);
      // Nothing that lays panes out, inside «This tab» either.
      for (const id of ["tab-sheet-split-right", "tab-menu-zoom", "tab-sheet-level-move-to-group"]) expect(await findInTabSheet(page, id), id).toBeNull();
      expect(await short(), "and in the level it opened").toEqual([]);
    });
  });
});
