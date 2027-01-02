/**
 * The tabs in the column, with the defaults of 24/11.
 *
 * A new client lists its tabs in the column instead of the strip on top, and
 * every tab has three states: open (the row has a background), closed (the
 * row stays, without one), archived (the row leaves). Pinned tabs open on
 * their own and cannot be closed. The rows keep the order the person gives
 * them by dragging.
 *
 * The rest of the suite starts with the options of before (see the
 * `storageState` in playwright.config.ts): this file drops them, so what runs
 * here is what a person who never touched the View menu gets.
 */
import { test, expect, type Page, type APIRequestContext, type Locator } from "@playwright/test";
import fs from "node:fs";
import { createTopic, deleteTopic, fetchTopic, resetPaneStore, seedPaneStore, seedProjectInnerChats, seedProjectPane, waitForPaneStoreQuiet } from "./helpers/api-fixtures";
import { canonicalTmpRoot, removeTmpDir } from "./helpers/file-project";
import { E2E_BASE } from "./helpers/test-server";
import { hermetic } from "./fixtures/hermetic";
import { findRowInTabSheet, openTabSheet } from "./helpers/tab-sheet";

hermetic(test);

// The board keys of the shared storageState, without `app-settings`: the defaults.
test.use({
  storageState: {
    cookies: [],
    origins: [{
      origin: E2E_BASE,
      localStorage: [
        { name: "topics.board.showDone", value: "true" },
        { name: "topics.board.preset", value: "all" },
      ],
    }],
  },
});

type Made = { id: string; name: string };

async function openChats(request: APIRequestContext, chats: Made[]): Promise<void> {
  await seedPaneStore(request, () => ({
    panes: Object.fromEntries(chats.map((c) => [c.id, { id: c.id, type: "chat", title: c.name, topicId: c.id }])),
    groups: {
      "group:default": { id: "group:default", paneIds: chats.map((c) => c.id), splitRatio: 1, splitAxis: "horizontal" },
    },
    projects: {},
    groupOrder: ["group:default"],
    closedStack: [],
  }));
}

async function setSidebar(request: APIRequestContext, extra: Record<string, unknown>): Promise<void> {
  await request.put(`${E2E_BASE}/api/ui-state/sidebar-state`, {
    data: { viewMode: "timeline", showArchived: false, expandedNodes: [], pinnedItems: [], pinnedLayout: [], ...extra },
    ignoreHTTPSErrors: true,
  });
}

async function openApp(page: Page): Promise<void> {
  await page.goto("/");
  await expect(page.locator('[aria-label="Topics sidebar"]')).toBeVisible({ timeout: 15_000 });
}

// A pin outlives its chat, on purpose. Left by the test before, its tile lands above
// the rows once the page has loaded, and they slide away from a pointer already on them.
test.beforeEach(async ({ request }) => { await setSidebar(request, {}); });

/** The row of a top-level chat in the hand-ordered list. */
const row = (page: Page, id: string): Locator => page.locator(`[data-order-id="${id}"] [role="treeitem"]`).first();

/** The ids of `ids` in the order the column shows them. */
async function shownOrder(page: Page, ids: string[]): Promise<string[]> {
  return page.evaluate((wanted) => {
    const all = [...document.querySelectorAll<HTMLElement>("[data-order-list] > [data-order-id]")].map((el) => el.dataset.orderId ?? "");
    return all.filter((id) => wanted.includes(id));
  }, ids);
}

/** Open per the pane store: the pane exists and a group holds it. */
async function isOpen(request: APIRequestContext, id: string): Promise<boolean> {
  const res = await request.get(`${E2E_BASE}/api/ui-state/pane-store-v2`, { ignoreHTTPSErrors: true });
  const body = (await res.json()) as { value?: { panes?: Record<string, unknown>; groups?: Record<string, { paneIds?: string[] }> } };
  const store = body.value ?? {};
  return !!store.panes?.[id] && Object.values(store.groups ?? {}).some((g) => g.paneIds?.includes(id));
}

test.describe("@sidebar-tab-states tabs in the column: open, closed, archived", () => {
  const made: Made[] = [];

  test.afterEach(async ({ request }) => {
    for (const t of made.splice(0)) await deleteTopic(request, t.id).catch(() => {});
  });

  test("side is the default: no strip on top, open tabs are rows with a background", async ({ page, request }) => {
    test.info().annotations.push({ type: "spec", description: "TABPOS-01" });
    const a = await createTopic(request, `Side-A-${Date.now()}`);
    const b = await createTopic(request, `Side-B-${Date.now()}`);
    made.push(a, b);
    await openChats(request, [a, b]);
    await openApp(page);

    await expect(row(page, a.id)).toHaveAttribute("data-tab-state", "open", { timeout: 10_000 });
    await expect(row(page, b.id)).toHaveAttribute("data-tab-state", "open");
    await expect(page.getByTestId("panel-tab-bar")).toHaveCount(0);
    // The column closed: still no strip, the tabs are in one place or the
    // other (25/11). The title row keeps the surface in front.
    await page.keyboard.press("ControlOrMeta+b");
    await expect(page.getByTestId("sidebar-reopen")).toBeVisible({ timeout: 5_000 });
    await expect(page.getByTestId("panel-tab-bar")).toHaveCount(0);
    await expect(page.locator('[data-testid="cell-title-tab"] [role="tab"]')).toHaveCount(1);
  });

  test("on top: the strip holds the open tabs and the column leaves them out", async ({ browser, request }) => {
    test.info().annotations.push({ type: "spec", description: "TABPOS-01" });
    const a = await createTopic(request, `Top-A-${Date.now()}`);
    made.push(a);
    await openChats(request, [a]);
    const ctx = await browser.newContext({
      storageState: { cookies: [], origins: [{ origin: E2E_BASE, localStorage: [{ name: "app-settings", value: JSON.stringify({ tabsPosition: "top" }) }] }] },
    });
    const page = await ctx.newPage();
    await page.goto(E2E_BASE + "/");
    await expect(page.locator(`[role="tab"][data-pane-id="${a.id}"]`)).toBeVisible({ timeout: 15_000 });
    await expect(page.locator(`[data-order-id="${a.id}"]`)).toHaveCount(0);
    await ctx.close();
  });

  test("closing a row leaves it closed, a click opens it again, its circle archives it", async ({ page, request }) => {
    test.info().annotations.push({ type: "spec", description: "TABPOS-02" });
    // Two undoable countdowns of 3 s each (close, then archive) on top of a
    // load: measured 9 s for the first navigation on a busy runner, 30 s ran out.
    test.setTimeout(60_000);
    const a = await createTopic(request, `Close-A-${Date.now()}`);
    const b = await createTopic(request, `Close-B-${Date.now()}`);
    made.push(a, b);
    await openChats(request, [a, b]);
    await openApp(page);

    // One gesture closes: the row stays, without its background (the bug of
    // before marked it "done" and wanted a second close).
    const rb = row(page, b.id);
    await rb.hover();
    await rb.getByTestId("topic-row-close").click();
    await expect(rb).toHaveAttribute("data-tab-state", "closed", { timeout: 10_000 });
    await expect.poll(() => isOpen(request, b.id), { timeout: 10_000 }).toBe(false);
    expect((await fetchTopic(request, b.id))?.archived).toBeFalsy();

    // A click on the closed row opens the tab again.
    await rb.click();
    await expect(rb).toHaveAttribute("data-tab-state", "open", { timeout: 10_000 });

    // Closed again: at rest the closed row has no command (the circle means
    // «close», and it is closed); Shift reveals the archive glyph, which
    // archives it, and the row leaves the column.
    await rb.hover();
    await rb.getByTestId("topic-row-close").click();
    await expect(rb).toHaveAttribute("data-tab-state", "closed", { timeout: 10_000 });
    await rb.hover();
    await expect(rb.getByTestId("topic-row-archive")).toHaveCount(0);
    await page.keyboard.down("Shift");
    await rb.hover({ position: { x: 20, y: 10 } });
    await rb.getByTestId("topic-row-archive").click();
    await page.keyboard.up("Shift");
    await expect(page.locator(`[data-order-id="${b.id}"]`)).toHaveCount(0, { timeout: 15_000 });
    await expect.poll(async () => (await fetchTopic(request, b.id))?.archived, { timeout: 10_000 }).toBe(true);
  });

  test("every tab takes the hover ground, a closed one too, except right after its close and with the pointer away", async ({ page, request }) => {
    test.info().annotations.push({ type: "spec", description: "TABPOS-02" });
    // 25/11, the owner: "shouldn't the hover background appear for all of
    // them?". A closed row had none, the pointer included, for two reasons
    // that are now handled where they happen (`lib/hoverQuiet.ts`): the row a
    // click just closed stays under the pointer, and WKWebView leaves a hover
    // on after the pointer leaves the window.
    const a = await createTopic(request, `Hover-A-${Date.now()}`);
    const b = await createTopic(request, `Hover-B-${Date.now()}`);
    made.push(a, b);
    await openChats(request, [a, b]);
    await openApp(page);

    const ra = row(page, a.id);
    const rb = row(page, b.id);
    const fillAlpha = (l: Locator): Promise<number> => l.evaluate((el) => {
      const m = getComputedStyle(el).backgroundColor.match(/[\d.]+/g) ?? [];
      return m.length >= 4 ? Number(m[3]) : m.length === 3 ? 1 : 0;
    });

    // Closed under the pointer: the ground goes with the close, or the close
    // looks like it did nothing.
    await rb.hover();
    await rb.getByTestId("topic-row-close").click();
    await expect(rb).toHaveAttribute("data-tab-state", "closed", { timeout: 10_000 });
    await expect(rb).toHaveAttribute("data-hover-quiet", "");
    await expect.poll(() => fillAlpha(rb)).toBe(0);

    // The pointer leaves and comes back: a closed tab lights like any tab.
    await ra.hover();
    await expect(rb).not.toHaveAttribute("data-hover-quiet", "");
    await expect.poll(() => fillAlpha(ra)).toBeGreaterThan(0);
    await rb.hover();
    await expect.poll(() => fillAlpha(rb)).toBeGreaterThan(0);

    // The pointer leaves the window while `:hover` stays on, as WKWebView
    // does: the closed row's ground waits for the pointer to come back.
    await page.evaluate(() => document.dispatchEvent(new MouseEvent("mouseout", { bubbles: true, relatedTarget: null })));
    await expect(page.locator("html")).toHaveAttribute("data-pointer-away", "");
    await expect.poll(() => fillAlpha(rb)).toBe(0);
    await page.mouse.move(10, 300);
    await rb.hover();
    await expect(page.locator("html")).not.toHaveAttribute("data-pointer-away", "");
    await expect.poll(() => fillAlpha(rb)).toBeGreaterThan(0);
  });

  test("inside a pinned project, only its open tabs have a fill and closing one shows", async ({ page, request }) => {
    test.info().annotations.push({ type: "spec", description: "TABPOS-02" });
    // 25/11: the band of a pinned project painted the open tabs' grey under
    // every row, and its rows had no state: closing a chat in it changed
    // nothing on screen.
    test.setTimeout(60_000);
    const name = `e2e-tabpos-band-${Date.now()}`;
    const dir = `${canonicalTmpRoot()}/${name}`;
    fs.mkdirSync(dir, { recursive: true });
    try {
      const a = await createTopic(request, `BandA-${Date.now()}`, { projectPath: dir });
      const b = await createTopic(request, `BandB-${Date.now()}`, { projectPath: dir });
      made.push(a, b);
      await resetPaneStore(request, []);
      await seedProjectPane(request, dir);
      await seedProjectInnerChats(request, dir, [a.id, b.id]);
      await setSidebar(request, { pinnedItems: [`project:${dir}`], pinnedLayout: [{ keys: [`project:${dir}`], widths: [1] }] });
      await waitForPaneStoreQuiet(request);
      await openApp(page);

      const tile = page.getByTestId("pinned-tile").and(page.getByRole("treeitem", { name }));
      await tile.click();
      const band = page.getByTestId("pinned-expansion");
      await expect(band).toBeVisible({ timeout: 15_000 });
      const ra = band.getByRole("treeitem", { name: new RegExp(a.name) });
      const rb = band.getByRole("treeitem", { name: new RegExp(b.name) });
      await expect(ra).toHaveAttribute("data-tab-state", "open", { timeout: 10_000 });
      await expect(rb).toHaveAttribute("data-tab-state", "open");

      const fillAlpha = (l: Locator): Promise<number> => l.evaluate((el) => {
        const m = getComputedStyle(el).backgroundColor.match(/[\d.]+/g) ?? [];
        return m.length >= 4 ? Number(m[3]) : m.length === 3 ? 1 : 0;
      });
      // No box under the rows: the band itself is transparent.
      expect(await fillAlpha(band)).toBe(0);
      // The same 6px step as the rows of the tree.
      const [boxA, boxB] = [await ra.boundingBox(), await rb.boundingBox()];
      const step = Math.abs(boxB!.y - (boxA!.y + boxA!.height));
      expect(Math.abs(Math.min(step, Math.abs(boxA!.y - (boxB!.y + boxB!.height))) - 6)).toBeLessThanOrEqual(1);

      await rb.hover();
      await rb.getByTestId("topic-row-close").click();
      await expect(rb).toHaveAttribute("data-tab-state", "closed", { timeout: 15_000 });
      await page.mouse.move(900, 600);
      await expect.poll(() => fillAlpha(rb)).toBe(0);
      await expect.poll(() => fillAlpha(ra)).toBeGreaterThan(0);
      expect((await fetchTopic(request, b.id))?.archived).toBeFalsy();
      await page.screenshot({ path: test.info().outputPath("band-1440.png") });
    } finally {
      removeTmpDir(dir);
    }
  });

  test("a chat closed inside its project window stays under the project, not archived", async ({ page, request }) => {
    test.info().annotations.push({ type: "spec", description: "TABPOS-02" });
    test.setTimeout(60_000);
    const dir = `${canonicalTmpRoot()}/e2e-tabpos-project-${Date.now()}`;
    fs.mkdirSync(dir, { recursive: true });
    try {
      const chat = await createTopic(request, `Inner-${Date.now()}`, { projectPath: dir });
      made.push(chat);
      await resetPaneStore(request, []);
      await seedProjectPane(request, dir);
      await seedProjectInnerChats(request, dir, [chat.id]);
      await waitForPaneStoreQuiet(request);
      await openApp(page);

      const r = page.getByRole("treeitem", { name: new RegExp(chat.name) }).first();
      await expect(r).toBeVisible({ timeout: 10_000 });
      await r.hover();
      await r.getByTestId("topic-row-close").click();
      // Closed: the row stays under its project, and Shift shows its archive.
      await expect(r).toHaveAttribute("data-tab-state", "closed", { timeout: 15_000 });
      await page.keyboard.down("Shift");
      await r.hover({ position: { x: 20, y: 10 } });
      await expect(r.getByTestId("topic-row-archive")).toBeAttached({ timeout: 15_000 });
      await page.keyboard.up("Shift");
      expect((await fetchTopic(request, chat.id))?.archived).toBeFalsy();
    } finally {
      removeTmpDir(dir);
    }
  });

  test("a pinned tab opens on its own and cannot be closed", async ({ page, request }) => {
    test.info().annotations.push({ type: "spec", description: "TABPOS-03" });
    const p = await createTopic(request, `Pinned-${Date.now()}`);
    made.push(p);
    await openChats(request, []);
    await setSidebar(request, { pinnedItems: [p.id] });
    await openApp(page);

    await expect.poll(() => isOpen(request, p.id), { timeout: 15_000 }).toBe(true);

    const tile = page.getByTestId("sidebar-pinned-section").getByTestId("pinned-tile").and(page.getByRole("treeitem", { name: p.name }));
    await tile.click();
    // Without the strip a tab closes from its title's sheet (⌘W is the desktop
    // shell's): for a pinned tab the sheet has no Close anywhere, and unpinning
    // is the way out.
    await openTabSheet(page, page.locator('[data-testid="cell-title-tab"] [role="tab"]'));
    expect(await findRowInTabSheet(page, "Chiudi")).toBeNull();
    expect(await findRowInTabSheet(page, "Togli pin")).not.toBeNull();
    expect(await isOpen(request, p.id)).toBe(true);
  });

  test("on the phone, the pins that open on load leave the open tabs open", async ({ browser, request }) => {
    test.info().annotations.push({ type: "spec", description: "TABPOS-03" });
    const p = await createTopic(request, `PhonePin-${Date.now()}`);
    const o = await createTopic(request, `PhoneOpen-${Date.now()}`);
    made.push(p, o);
    await openChats(request, [o]);
    await setSidebar(request, { pinnedItems: [p.id] });
    // On the phone opening a chat REPLACES the open ones: the pins must not go that way.
    const ctx = await browser.newContext({
      viewport: { width: 375, height: 812 },
      isMobile: true,
      hasTouch: true,
      storageState: { cookies: [], origins: [] },
    });
    const page = await ctx.newPage();
    await page.goto(E2E_BASE + "/");
    await expect.poll(() => isOpen(request, p.id), { timeout: 15_000 }).toBe(true);
    expect(await isOpen(request, o.id)).toBe(true);
    await expect(row(page, o.id)).toHaveAttribute("data-tab-state", "open");
    await ctx.close();
  });

  test("rows keep the order they are dragged into, across a reload", async ({ page, request }) => {
    test.info().annotations.push({ type: "spec", description: "TABPOS-04" });
    const a = await createTopic(request, `Order-A-${Date.now()}`);
    const b = await createTopic(request, `Order-B-${Date.now()}`);
    const c = await createTopic(request, `Order-C-${Date.now()}`);
    made.push(a, b, c);
    await openChats(request, [a, b, c]);
    await openApp(page);
    const ids = [a.id, b.id, c.id];
    await expect.poll(() => shownOrder(page, ids).then((o) => o.length), { timeout: 10_000 }).toBe(3);

    const before = await shownOrder(page, ids);
    const last = before[2];
    const first = before[0];
    // The order reaches the server with the sidebar state, a second after the
    // drag: the reload waits for that write, not for a clock.
    const saved = page.waitForResponse((r) => r.url().includes("/api/ui-state/sidebar-state") && r.request().method() === "PUT");
    // Drop on the top edge of the first row: the last one goes above it. The
    // gesture is HTML5 events on one DataTransfer, as in drag-preview.spec.ts:
    // the system drag through the remote browser sometimes never delivered the
    // drop, and a red that measures the harness says nothing about the list.
    const source = row(page, last);
    const target = row(page, first);
    const dt = await page.evaluateHandle(() => new DataTransfer());
    const at = async (l: Locator, fy: number) => {
      const box = (await l.boundingBox())!;
      return { clientX: box.x + 40, clientY: box.y + box.height * fy };
    };
    await source.dispatchEvent("dragstart", { dataTransfer: dt, ...(await at(source, 0.5)) });
    await target.dispatchEvent("dragenter", { dataTransfer: dt, ...(await at(target, 0.1)) });
    await target.dispatchEvent("dragover", { dataTransfer: dt, ...(await at(target, 0.1)) });
    await expect(page.getByTestId("order-drop-line")).toBeVisible();
    await target.dispatchEvent("drop", { dataTransfer: dt, ...(await at(target, 0.1)) });
    await source.dispatchEvent("dragend", { dataTransfer: dt });
    const expected = [last, before[0], before[1]];
    await expect.poll(() => shownOrder(page, ids), { timeout: 5_000 }).toEqual(expected);
    await saved;

    await page.reload();
    await expect(page.locator('[aria-label="Topics sidebar"]')).toBeVisible({ timeout: 15_000 });
    await expect.poll(() => shownOrder(page, ids), { timeout: 10_000 }).toEqual(expected);
  });
});

/**
 * Closed rows and the door rows, 10/12 (the owner): a closed row is archived
 * from its right-click menu, or from the archive glyph shown while Shift is
 * held, never from the circle, which says «close». Automations, Agents, Board
 * and System are tabs too: their row is selected only when in front, its
 * circle closes the tab and its right click opens a menu.
 * Screens for the design-system gate go to test-results/visual-proof.
 */
test.describe("@sidebar-tab-states closed rows and door rows", () => {
  const made: Made[] = [];
  const SHOTS = "test-results/visual-proof";

  test.afterEach(async ({ request }) => {
    for (const t of made.splice(0)) await deleteTopic(request, t.id).catch(() => {});
  });

  test("a closed row shows no command at rest and the archive glyph with Shift", async ({ page, request }) => {
    test.info().annotations.push({ type: "spec", description: "TABPOS-02" });
    test.setTimeout(180_000);
    const a = await createTopic(request, `Shift-A-${Date.now()}`);
    const b = await createTopic(request, `Shift-B-${Date.now()}`);
    made.push(a, b);
    await openChats(request, [a, b]);
    await openApp(page);

    const rb = row(page, b.id);
    await rb.hover({ position: { x: 30, y: 10 } });
    await rb.getByTestId("topic-row-close").click();
    await expect(rb).toHaveAttribute("data-tab-state", "closed", { timeout: 10_000 });

    // At rest and under the pointer: no circle, no glyph.
    await page.mouse.move(0, 0);
    await rb.hover({ position: { x: 20, y: 10 } });
    await expect(rb.getByTestId("topic-row-archive")).toHaveCount(0);

    // Shift held: the archive glyph, an icon and not the empty circle.
    await page.keyboard.down("Shift");
    await rb.hover({ position: { x: 24, y: 12 } });
    const archive = rb.getByTestId("topic-row-archive");
    await expect(archive).toBeVisible();
    await expect(archive.locator("svg")).toHaveCount(1);
    fs.mkdirSync(SHOTS, { recursive: true });
    await page.locator('[aria-label="Topics sidebar"]').screenshot({ path: `${SHOTS}/closed-row-shift-sidebar.png` });
    // Widest first: below 768 the column folds away, and it stays folded.
    for (const w of [3440, 1440, 768, 375]) {
      await page.setViewportSize({ width: w, height: 900 });
      await rb.hover({ position: { x: 24, y: 12 }, timeout: 3_000 }).catch(() => {});
      await page.screenshot({ path: `${SHOTS}/closed-row-shift-${w}.png` });
    }
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.reload();
    await expect(rb).toHaveAttribute("data-tab-state", "closed", { timeout: 15_000 });
    await rb.hover({ position: { x: 24, y: 12 } });
    await page.keyboard.up("Shift");
    await rb.hover({ position: { x: 26, y: 12 } });
    await expect(archive).toHaveCount(0);

    // The right-click menu archives it too.
    await rb.click({ button: "right" });
    await page.getByRole("menuitem", { name: "Archivia" }).click();
    // A chat asks once before it goes to the archive.
    await page.getByRole("button", { name: "Archivia", exact: true }).click();
    await expect(page.locator(`[data-order-id="${b.id}"]`)).toHaveCount(0, { timeout: 15_000 });
    await expect.poll(async () => (await fetchTopic(request, b.id))?.archived, { timeout: 10_000 }).toBe(true);
  });

  test("the Automations row is a tab: selected only in front, its circle closes it, its right click opens a menu", async ({ page, request }) => {
    test.info().annotations.push({ type: "spec", description: "TABPOS-05" });
    test.setTimeout(180_000);
    const a = await createTopic(request, `Door-A-${Date.now()}`);
    made.push(a);
    await openChats(request, [a]);
    await openApp(page);

    const door = page.getByTestId("sidebar-agents");
    await expect(door).toHaveAttribute("data-tab-state", "closed", { timeout: 15_000 });

    // Right click on the closed door: the Open item opens it, in front.
    await door.click({ button: "right" });
    await page.getByRole("menuitem", { name: "Apri" }).click();
    await expect(door).toHaveAttribute("data-tab-state", "open", { timeout: 10_000 });
    await expect(door).toHaveAttribute("aria-selected", "true");

    // Another tab in front: the door stays open but is no longer selected.
    await row(page, a.id).click();
    await expect(door).toHaveAttribute("aria-selected", "false", { timeout: 10_000 });
    await expect(door).toHaveAttribute("data-tab-state", "open");
    fs.mkdirSync(SHOTS, { recursive: true });
    await door.hover();
    await page.locator('[aria-label="Topics sidebar"]').screenshot({ path: `${SHOTS}/door-row-open-sidebar.png` });
    for (const w of [3440, 1440, 768, 375]) {
      await page.setViewportSize({ width: w, height: 900 });
      await door.hover({ timeout: 3_000 }).catch(() => {});
      await page.screenshot({ path: `${SHOTS}/door-row-open-${w}.png` });
    }
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.reload();
    await expect(door).toHaveAttribute("data-tab-state", "open", { timeout: 15_000 });

    // The circle closes the tab; the door stays, closed.
    await door.hover();
    await door.getByTestId("row-close-tab").click();
    await expect(door).toHaveAttribute("data-tab-state", "closed", { timeout: 15_000 });
    await expect(door).toBeVisible();

    // Its menu now offers Open, and a click on a menu item does not reopen the
    // row through the portal's bubbling: Escape closes the menu, nothing opens.
    await door.click({ button: "right" });
    await expect(page.getByRole("menuitem", { name: "Apri" })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(door).toHaveAttribute("data-tab-state", "closed");
  });

  test("a closed web page is archived from its right-click menu, and a page of the app closes without a row", async ({ page, request }) => {
    test.info().annotations.push({ type: "spec", description: "TABPOS-02" });
    test.setTimeout(180_000);
    const web = { id: "browser:e2e-price-list", type: "browser", title: "Listino di primavera", url: `${E2E_BASE}/manifest.json` };
    await seedPaneStore(request, () => ({
      panes: { [web.id]: web },
      groups: { "group:default": { id: "group:default", paneIds: [web.id], splitRatio: 1, splitAxis: "horizontal" } },
      projects: {}, groupOrder: ["group:default"], closedStack: [],
    }));
    await openApp(page);
    const webRow = page.locator(`[data-order-id="${web.id}"] [data-tab-state]`).first();
    await expect(webRow).toHaveAttribute("data-tab-state", "open", { timeout: 15_000 });
    await webRow.click({ button: "right" });
    await page.getByRole("menuitem", { name: /^Chiudi/ }).click();
    await expect(webRow).toHaveAttribute("data-tab-state", "closed", { timeout: 15_000 });
    await webRow.click({ button: "right" });
    await page.getByRole("menuitem", { name: "Archivia" }).click();
    await expect(webRow).toHaveCount(0, { timeout: 15_000 });

    // There is one profile, always in its menu: closed, it keeps nothing and leaves no row.
    await page.evaluate(() => window.dispatchEvent(new CustomEvent("topics:open-utility", { detail: { type: "profile" } })));
    const pageRow = page.getByTestId("sidebar-utility-profile");
    await expect(pageRow).toHaveAttribute("data-tab-state", "open", { timeout: 15_000 });
    await pageRow.click({ button: "right" });
    await page.getByRole("menuitem", { name: /^Chiudi/ }).click();
    await expect(pageRow).toHaveCount(0, { timeout: 15_000 });
  });
});
