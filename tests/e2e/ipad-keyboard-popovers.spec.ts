import type { Locator, Page } from "@playwright/test";
import { test, expect } from "./fixtures/browser-v2.fixture";
import { goToApp } from "./helpers";
import { createTopic, deleteTopic, waitForTopicVisible } from "./helpers/api-fixtures";
import { hermetic } from "./fixtures/hermetic";
import { hostNativePage } from "./helpers/native-host-page";
import { E2E_BASE } from "./helpers/test-server";
import { nextFrames } from "./helpers/frame-probe";
import { openTabSheet } from "./helpers/tab-sheet";

hermetic(test);
// An 11-inch iPad lying down, with a finger.
test.use({ hasTouch: true, viewport: { width: 1180, height: 734 } });

/** The keyboard of an 11-inch iPad lying down: the viewport goes from 734 to 312 px (iOS 26.5 simulator). */
const KEYBOARD = 422;

/**
 * Safari's keyboard scroll, made by hand as in topic-browser-window-keyboard.spec.ts:
 * the body moves up until `field` sits on the keyboard, which is how far Safari
 * scrolls: 422 px for a composer at the bottom, 79 for the one an empty topic
 * holds mid-screen. Any of them is counted twice by a box fixed at a client
 * rect. A number is the scroll itself, for a screen with no composer on it.
 * The transform moves the page's rects and, as the containing block of the
 * fixed boxes, their origin too.
 */
async function keyboardUp(page: Page, field: Locator | number): Promise<void> {
  let scroll = typeof field === "number" ? field : 0;
  if (typeof field !== "number") {
    const box = await field.boundingBox();
    scroll = Math.round(box!.y + box!.height - (page.viewportSize()!.height - KEYBOARD));
  }
  expect(scroll, "the keyboard covers the field, so Safari has to scroll").toBeGreaterThan(50);
  await page.evaluate((by) => {
    document.body.style.transform = `translateY(${-by}px)`;
    window.dispatchEvent(new Event("scroll"));
  }, scroll);
  await nextFrames(page, 3);
}

/** A popover and the button that opens it, and how to open it. */
interface Door {
  name: string;
  button: Locator;
  panel: Locator;
  open: () => Promise<void>;
  /** A row that has to be in the panel before it is measured. */
  lateRow?: Locator;
}

/**
 * Where each door's panel opens, as its offset from its button: opened,
 * measured, closed again with Escape. The keyboard may move both on the screen,
 * never one away from the other.
 */
async function offsets(page: Page, doors: Door[]): Promise<Map<string, { x: number; y: number }>> {
  const out = new Map<string, { x: number; y: number }>();
  for (const door of doors) {
    await door.open();
    await expect(door.panel, door.name).toBeVisible();
    await nextFrames(page, 2);
    const [p, b] = await Promise.all([door.panel.boundingBox(), door.button.boundingBox()]);
    expect(p && b, `${door.name}: both boxes`).toBeTruthy();
    out.set(door.name, { x: Math.round(p!.x - b!.x), y: Math.round(p!.y - b!.y) });
    await page.keyboard.press("Escape");
    await expect(door.panel, door.name).toHaveCount(0);
  }
  return out;
}

/** Soft, so a red run names every door that moved. */
function expectSameOffsets(down: Map<string, { x: number; y: number }>, up: Map<string, { x: number; y: number }>): void {
  for (const [name, d] of down) {
    const u = up.get(name)!;
    expect.soft(Math.abs(u.y - d.y), `${name}: vertical offset from its button moved (down ${d.y}, up ${u.y})`).toBeLessThanOrEqual(1);
    expect.soft(Math.abs(u.x - d.x), `${name}: horizontal offset from its button moved (down ${d.x}, up ${u.x})`).toBeLessThanOrEqual(1);
  }
}

/**
 * The same keyboard with its real height: the visual viewport ends on its edge
 * and the page is scrolled to `field`. Without the height, a menu that opens
 * down lands on room the person does not have.
 */
async function realKeyboardUp(page: Page, field: Locator): Promise<void> {
  const left = page.viewportSize()!.height - KEYBOARD;
  const box = (await field.boundingBox())!;
  const scroll = Math.round(box.y + box.height - left);
  expect(scroll, "the keyboard covers the field, so Safari has to scroll").toBeGreaterThan(50);
  await page.evaluate(({ by, height }) => {
    const viewport = window.visualViewport!;
    Object.defineProperty(viewport, "height", { configurable: true, value: height });
    Object.defineProperty(viewport, "offsetTop", { configurable: true, value: by });
    document.body.style.transform = `translateY(${-by}px)`;
    viewport.dispatchEvent(new Event("resize"));
    window.dispatchEvent(new Event("scroll"));
  }, { by: scroll, height: left });
  await nextFrames(page, 3);
}

/** The keyboard of `realKeyboardUp` goes away: the visual viewport is the browser's own again. */
async function realKeyboardDown(page: Page): Promise<void> {
  await page.evaluate(() => {
    const viewport = window.visualViewport!;
    for (const name of ["height", "offsetTop"] as const) Reflect.deleteProperty(viewport, name);
    document.body.style.transform = "";
    viewport.dispatchEvent(new Event("resize"));
    window.dispatchEvent(new Event("scroll"));
  });
  await nextFrames(page, 3);
}

/**
 * A panel over ten frames in a row, read inside the page: from here two reads
 * can skip a frame and miss a height that comes and goes. `styleWrites` counts the
 * times its place or its ceiling was written, also twice within one frame.
 */
async function tenFrames(panel: Locator): Promise<{ heights: number[]; ceilings: string[]; styleWrites: number }> {
  return panel.evaluate(async (el: HTMLElement) => {
    const heights: number[] = [];
    const ceilings: string[] = [];
    let styleWrites = 0;
    const observer = new MutationObserver((records) => { styleWrites += records.length; });
    observer.observe(el, { attributes: true, attributeFilter: ["style"] });
    for (let i = 0; i < 10; i++) {
      await new Promise((next) => requestAnimationFrame(next));
      heights.push(Math.round(el.getBoundingClientRect().height));
      ceilings.push(el.style.maxHeight || "none");
    }
    observer.disconnect();
    return { heights, ceilings, styleWrites };
  });
}

/**
 * Each door's panel hangs from its button, 4 to 6 px off its edge, level with it,
 * and lies whole between the top of the screen and `bottom`, the last line seen.
 */
async function expectOnButton(page: Page, doors: Door[], bottom: number, when: string): Promise<void> {
  for (const door of doors) {
    await door.open();
    await expect(door.panel, door.name).toBeVisible();
    // The menu is judged with every row in it: one that arrives late made it taller, and it changed side.
    if (door.lateRow) await expect(door.lateRow, `${door.name}: its late row`).toBeVisible();
    await nextFrames(page, 2);
    const [p, b] = await Promise.all([door.panel.boundingBox(), door.button.boundingBox()]);
    const [panel, button] = [p!, b!];
    const gap = Math.round(Math.max(button.y - (panel.y + panel.height), panel.y - (button.y + button.height)));
    const said = `${door.name}, ${when}: panel ${Math.round(panel.y)}-${Math.round(panel.y + panel.height)}, button ${Math.round(button.y)}-${Math.round(button.y + button.height)}, seen 0-${bottom}`;
    expect.soft(gap, `on its button, ${said}`).toBeGreaterThanOrEqual(4);
    expect.soft(gap, `on its button, ${said}`).toBeLessThanOrEqual(6);
    expect.soft(panel.y, `top in view, ${said}`).toBeGreaterThanOrEqual(0);
    expect.soft(panel.y + panel.height, `bottom above the keyboard, ${said}`).toBeLessThanOrEqual(bottom);
    await page.keyboard.press("Escape");
    await expect(door.panel, door.name).toHaveCount(0);
  }
}

/**
 * THE MENUS OPENED WHILE TYPING left the screen on an iPad (14/10): fixed at
 * their button's client rect, which already carries the keyboard's scroll, they
 * landed that much above it (422 px with the composer at the bottom).
 * `/permissions`, `/effort` and `/context` open them with the keyboard up by
 * construction. Three ways of placing, one each: the shared `Menu` (the «+»), a
 * hand-written `bottom` (the context inspector).
 *
 * Both have to stay on their button and in view. In an empty chat the composer
 * is mid-screen, and the «+» menu (336 px) is taller than what the keyboard
 * leaves above it (142): it is cut there and scrolls.
 *
 * @covers POPOVER-02
 */
test("on an iPad with the keyboard up, the composer's menus open on their buttons", async ({ page, request }) => {
  test.setTimeout(120_000);
  const topic = await createTopic(request, `E2E-KBD-POPOVERS-${Date.now()}`);
  try {
    await goToApp(page);
    await waitForTopicVisible(page, topic.id);
    await page.locator(`[data-pane-id="${topic.id}"], [data-topic-id="${topic.id}"]`).first().click();
    await expect(page.getByTestId("composer-add-menu")).toBeVisible();

    const door = (name: string, button: Locator, panel: Locator): Door => ({ name, button, panel, open: () => button.click() });
    const doors = [
      { ...door("«+» menu", page.getByTestId("composer-add-menu"), page.getByRole("menu")), lateRow: page.getByTestId("composer-tools") },
      door("context inspector", page.getByTestId("chat-input-context-ring"), page.locator('[data-popover="context-inspector"]')),
    ];
    await expectOnButton(page, doors, page.viewportSize()!.height, "keyboard down");
    await realKeyboardUp(page, page.getByTestId("composer-card"));
    await expectOnButton(page, doors, page.viewportSize()!.height - KEYBOARD, "keyboard up");
  } finally {
    await deleteTopic(request, topic.id).catch(() => {});
  }
});

/**
 * THE BELL'S PANEL, open while the keyboard comes up. Its list gives way inside
 * a panel that is cut, so the cut panel holds all its content: read from there,
 * its natural height seemed to fit, the cut went, it grew back and was cut
 * again, at every redraw and for ever.
 *
 * @covers POPOVER-02
 */
test("on an iPad with the keyboard up, the bell's panel is cut once and stays still, then is whole again", async ({ page, request }) => {
  test.setTimeout(120_000);
  const topic = await createTopic(request, `E2E-KBD-BELL-${Date.now()}`);
  try {
    for (let i = 0; i < 30; i++) {
      const posted = await request.post(`${E2E_BASE}/api/notifications`, { data: { kind: "chat-message", title: `Sample row ${i}`, dedupeKey: `kbd-bell-${topic.id}-${i}` } });
      expect(posted.ok()).toBe(true);
    }
    await goToApp(page);
    await waitForTopicVisible(page, topic.id);
    await page.locator(`[data-pane-id="${topic.id}"], [data-topic-id="${topic.id}"]`).first().click();
    await expect(page.getByTestId("composer-card")).toBeVisible();

    await page.getByTestId("inbox-button").click();
    const panel = page.getByTestId("inbox-panel");
    await panel.getByTestId("inbox-tab-history").click();
    await expect(panel.getByTestId("inbox-history-row").nth(29)).toBeAttached({ timeout: 15_000 });
    await nextFrames(page, 3);
    const whole = await tenFrames(panel);
    const seen = page.viewportSize()!.height - KEYBOARD;
    expect(whole.heights[0], "the panel is taller than what the keyboard leaves, or nothing is proved").toBeGreaterThan(seen);
    expect(whole.ceilings, "whole, it has no ceiling").toEqual(Array(10).fill("none"));

    await realKeyboardUp(page, page.getByTestId("composer-card"));
    const cut = await tenFrames(panel);
    const box = (await panel.boundingBox())!;
    test.info().annotations.push({ type: "measured", description: JSON.stringify({ whole, cut, box }) });
    const said = JSON.stringify(cut);
    expect.soft(cut.ceilings[0], `the keyboard cuts it, ${said}`).not.toBe("none");
    expect.soft(cut.heights, `the same height for ten frames, ${said}`).toEqual(Array(10).fill(cut.heights[0]));
    expect.soft(cut.styleWrites, `its ceiling never comes and goes, ${said}`).toBe(0);
    expect.soft(box.y, "its top is in view").toBeGreaterThanOrEqual(0);
    expect.soft(box.y + box.height, "its bottom is above the keyboard").toBeLessThanOrEqual(seen);

    await realKeyboardDown(page);
    expect.soft(await tenFrames(panel), "the keyboard gone, it is whole again").toEqual(whole);
  } finally {
    await deleteTopic(request, topic.id).catch(() => {});
  }
});

/**
 * The topic's browser window with the same keyboard up: its «+» menu, placed
 * once when it opens, and a tab's sheet, placed again on every frame (opened
 * first, it has to follow its tab into the scroll). The window's bar is above
 * the screen there, so the «+» takes a dispatched click.
 *
 * @covers POPOVER-02
 */
test("on an iPad with the keyboard up, the topic window's «+» menu and a tab's sheet stay on their tab", async ({ page, context, request }) => {
  test.setTimeout(120_000);
  const ctx = `e2e-kbd-popovers-${Date.now()}`;
  await hostNativePage(await context.newPage(), ctx, "<!doctype html><title>Kbd</title><p>Hosted page</p>", { size: { width: 1200, height: 800 }, title: "Kbd" });
  const topic = await createTopic(request, `E2E-KBD-POPOVERS-WIN-${Date.now()}`);
  try {
    await goToApp(page);
    await waitForTopicVisible(page, topic.id);
    const res = await request.put(`${E2E_BASE}/api/ui-state/topic-browser:${topic.id}`, {
      data: { mode: "exp", minPos: null, expandedWidth: 480, tabs: [{ contextId: ctx, url: "https://example.com/hosted", title: "Kbd", openedBy: "user" }], activeContextId: ctx, promoted: [] },
      ignoreHTTPSErrors: true,
    });
    expect(res.ok()).toBeTruthy();
    await page.reload();
    await waitForTopicVisible(page, topic.id);
    await page.locator(`[data-pane-id="${topic.id}"], [data-topic-id="${topic.id}"]`).first().click();
    await expect(page.getByTestId("topic-browser-window")).toBeVisible();

    const add = page.getByTestId("topic-browser-add");
    const doors: Door[] = [{ name: "window «+» menu", button: add, panel: page.getByTestId("topic-browser-add-menu"), open: () => add.dispatchEvent("click") }];
    const down = await offsets(page, doors);

    const tab = page.locator(`[data-testid="topic-browser-tab"][data-context-id="${ctx}"]`);
    const sheet = await openTabSheet(page, tab);
    await nextFrames(page, 2);
    const sheetGap = async () => {
      const [s, t] = await Promise.all([sheet.boundingBox(), tab.boundingBox()]);
      return Math.round(s!.y - (t!.y + t!.height));
    };
    expect(await sheetGap(), "sheet under its tab, keyboard down").toBe(0);
    await keyboardUp(page, page.getByTestId("composer-card"));
    expect.soft(await sheetGap(), "sheet under its tab, keyboard up").toBe(0);
    await page.keyboard.press("Escape");
    await expect(sheet).toHaveCount(0);

    expectSameOffsets(down, await offsets(page, doors));
  } finally {
    await deleteTopic(request, topic.id).catch(() => {});
  }
});

/**
 * A browser pane's page in a hosted iframe, the web client's path for a page the
 * Mac does not host: the frame lives in a fixed layer of its own and is laid over
 * its pane's slot, so the keyboard's scroll reached it twice as well. The pane
 * covers the chat here, so the scroll is the one a composer at the bottom asks.
 *
 * @covers POPOVER-02
 */
test("on an iPad with the keyboard up, a browser pane's hosted frame keeps covering its slot", async ({ page, browserProcessPageV2, request }) => {
  test.setTimeout(120_000);
  await browserProcessPageV2.mockBrowserWs({ framesPerSecond: 15 });
  await browserProcessPageV2.mockBrowserContexts([]);
  await browserProcessPageV2.mockRemoteBrowserPane({ connected: true, url: "https://example.com", title: "Example", hasScreenshot: true });
  await page.route(/\/api\/browsers\/framable/, (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ framable: true }) }));
  const topic = await createTopic(request, `E2E-KBD-FRAME-${Date.now()}`);
  try {
    await goToApp(page);
    await waitForTopicVisible(page, topic.id);
    await page.evaluate(({ tid, url }) => {
      window.dispatchEvent(new CustomEvent("browser:open-and-navigate", { detail: { topicId: tid, url } }));
    }, { tid: topic.id, url: "https://example.com" });
    await expect(page.getByTestId("browser-iframe")).toBeVisible({ timeout: 10_000 });

    const frame = page.locator("[data-browser-frame-for]");
    const slot = page.locator("[data-browser-frame-slot]");
    const offset = async () => {
      const [f, s] = await Promise.all([frame.boundingBox(), slot.boundingBox()]);
      return { x: Math.round(f!.x - s!.x), y: Math.round(f!.y - s!.y) };
    };
    const down = await offset();
    expect(Math.abs(down.x) + Math.abs(down.y), `frame on its slot, keyboard down (${down.x}, ${down.y})`).toBeLessThanOrEqual(1);
    await keyboardUp(page, KEYBOARD);
    const up = await offset();
    expect.soft(Math.abs(up.x) + Math.abs(up.y), `frame on its slot, keyboard up (${up.x}, ${up.y})`).toBeLessThanOrEqual(1);
  } finally {
    await deleteTopic(request, topic.id).catch(() => {});
  }
});
