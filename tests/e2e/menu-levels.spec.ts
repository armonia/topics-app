/**
 * The levels of a menu: one width through all of them, opened on the way of the
 * pointer, and a way back one step at a time.
 *
 * @covers MENU-01 @covers MENU-02 @covers MENU-03
 */
import { test, expect, type Page } from "@playwright/test";
import { hermetic } from "./fixtures/hermetic";
import { cleanupAll, createTopic, resetPaneStore, seedPaneStore } from "./helpers/api-fixtures";
import { goToApp } from "./helpers";
import { expectConstantWidth } from "./helpers/menu-width";
import { openUserMenuLevel } from "./helpers/user-menu";
import { fakeTauriShell } from "./helpers/fake-tauri-shell";
import { longPress } from "./helpers/long-press";
import { projectRow } from "./helpers/project-row";
import { openSceneInSidebar, seedScene } from "./helpers/shot-scene";
import { canonicalTmpRoot } from "./helpers/test-server";

hermetic(test);

// Eighty characters, one of them with no space to break at.
const LONG = "Preparare la presentazione trimestrale per il consiglio con numeri e grafici-2026";
const topics: string[] = [];

test.beforeAll(async ({ request }) => {
  for (const name of [LONG, "Rivedere il contratto di fornitura"]) topics.push((await createTopic(request, name)).id);
});
test.afterAll(async ({ request }) => { await cleanupAll(request, { topics }); });
test.beforeEach(async ({ request }) => { await resetPaneStore(request, topics); });

const row = (page: Page) => page.getByRole("treeitem", { name: LONG });
const menu = (page: Page) => page.getByRole("menu", { name: `Azioni per ${LONG}` });
const item = (page: Page, id: string) => page.getByTestId(`topic-menu-${id}`);
const level = (page: Page, id: string) => page.getByTestId(`topic-menu-${id}-menu`);

async function openMenu(page: Page) {
  await goToApp(page);
  await expect(row(page)).toBeVisible({ timeout: 15_000 });
  await row(page).click({ button: "right" });
  await expect(menu(page)).toBeVisible();
}

test("MENU-01: every level of the chat menu has the width of the menu, with a name of 80 characters", async ({ page }) => {
  test.info().annotations.push({ type: "spec", description: "MENU-01" });
  await openMenu(page);
  const hover = (id: string) => async () => { await item(page, id).hover(); return level(page, id); };
  const width = await expectConstantWidth([
    { name: "the menu", open: async () => menu(page) },
    { name: "Colore", open: hover("colour") },
    { name: "Disposizione", open: hover("layout") },
    { name: "Sposta", open: hover("move") },
    { name: "the menu again", open: async () => menu(page) },
  ]);
  expect(width).toBe(240);
  // Archiving is a question of the app, not a wider step of the menu.
  await menu(page).getByRole("menuitem", { name: "Archivia" }).click();
  const dialog = page.getByRole("dialog", { name: "Archiviare il topic?" });
  await expect(dialog).toContainText(LONG);
  await expect(page.getByRole("menu")).toHaveCount(0);
  expect(await dialog.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(0);
  await dialog.getByRole("button", { name: "Annulla" }).click();
});

test("MENU-02: a diagonal towards the level crosses other rows and does not lose it", async ({ page }) => {
  test.info().annotations.push({ type: "spec", description: "MENU-02" });
  await openMenu(page);
  await item(page, "layout").hover();
  await expect(level(page, "layout")).toBeVisible();
  const from = (await item(page, "layout").boundingBox())!;
  const crossed = (await item(page, "move").boundingBox())!;
  const panel = (await level(page, "layout").boundingBox())!;
  const start = { x: from.x + from.width * 0.5, y: from.y + from.height / 2 };
  const end = { x: panel.x + 12, y: panel.y + panel.height - 14 };
  await page.mouse.move(start.x, start.y);
  // The straight line really does run over the row below, slower than the 100 ms
  // after which that row would open its own level.
  const steps = 24;
  let entered = 0;
  let over = 0;
  for (let i = 1; i <= steps; i++) {
    const x = start.x + ((end.x - start.x) * i) / steps;
    const y = start.y + ((end.y - start.y) * i) / steps;
    await page.mouse.move(x, y);
    if (y > crossed.y && y < crossed.y + crossed.height && x < crossed.x + crossed.width) {
      entered ||= Date.now();
      over = Date.now() - entered;
    }
    // A hand takes a few frames per step: without them the path is a teleport.
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
  }
  expect(over, "the path crosses the row below for longer than its delay").toBeGreaterThan(100);
  await expect(level(page, "layout")).toBeVisible();
  await expect(level(page, "move")).toHaveCount(0);

  // Resting on the other row is a choice: its level opens and takes over.
  await item(page, "move").hover();
  await expect(level(page, "move")).toBeVisible();
  await expect(level(page, "layout")).toHaveCount(0);
});

test("MENU-02b: there and back with the keyboard alone, one level per key", async ({ page }) => {
  test.info().annotations.push({ type: "spec", description: "MENU-02" });
  await goToApp(page);
  await expect(row(page)).toBeVisible({ timeout: 15_000 });
  await row(page).focus();
  await page.keyboard.press("Shift+F10");
  await expect(menu(page)).toBeVisible();
  await page.keyboard.press("Home");
  for (let i = 0; i < 12 && !(await item(page, "colour").evaluate((el) => el === document.activeElement)); i++) {
    await page.keyboard.press("ArrowDown");
  }
  await expect(item(page, "colour")).toBeFocused();

  // In with the right arrow, out with the left one.
  await page.keyboard.press("ArrowRight");
  await expect(level(page, "colour").getByRole("button").first()).toBeFocused();
  await page.keyboard.press("ArrowLeft");
  await expect(level(page, "colour")).toHaveCount(0);
  await expect(item(page, "colour")).toBeFocused();

  // Out with Escape: one level, then the menu, then the row it was opened on.
  await item(page, "move").focus();
  await page.keyboard.press("ArrowRight");
  const search = level(page, "move").getByRole("textbox");
  await expect(search).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(level(page, "move").getByRole("menuitem").first()).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(level(page, "move")).toHaveCount(0);
  await expect(menu(page)).toBeVisible();
  await expect(item(page, "move")).toBeFocused();
  await page.keyboard.press("ArrowRight");
  await expect(search).toBeFocused();
  await page.keyboard.press("ArrowLeft");
  await expect(item(page, "move"), "an empty search gives the left arrow back").toBeFocused();
  await page.keyboard.press("Escape");
  await expect(menu(page)).toHaveCount(0);
  await expect(row(page)).toBeFocused();
});

test.describe("a preference with a gloss", () => {
  // A zone with a long name: the machine of the runner is on «UTC».
  test.use({ timezoneId: "Europe/Rome" });

  test("MENU-01b: in the 320 px levels the gloss is under its line, as wide as the row, and nothing is cut", async ({ page }) => {
    test.info().annotations.push({ type: "spec", description: "MENU-01" });
    await goToApp(page);
    // The level, a control with a gloss, a piece of that gloss.
    const cases = [
      ["appearance", "settings-language", "settings-language-support"],
      ["appearance", "settings-time-zone", "Quello del dispositivo ti segue"],
      ["view", "topics-menu-tabs-position", "Nella sidebar, anche chiusa"],
      ["view", "topics-menu-close-archives", "Spento: chiusa"],
    ] as const;
    for (const [name, control, gloss] of cases) {
      const panel = await openUserMenuLevel(page, name);
      // This gloss says what «off» does: it is there only when it is off.
      if (control === "topics-menu-close-archives") await panel.getByTestId(control).click();
      const text = gloss.startsWith("settings-") ? panel.getByTestId(gloss) : panel.getByText(gloss);
      await expect(text).toBeVisible();
      const seen = await text.evaluate((el, id) => {
        const button = el.closest('[role="menu"], [data-popover]')!.querySelector<HTMLElement>(`[data-testid="${id}"]`)!;
        let row = button.parentElement!;
        while (!row.contains(el)) row = row.parentElement!;
        const style = getComputedStyle(row);
        const inner = row.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
        let block = el as HTMLElement;
        while (getComputedStyle(block).display === "inline") block = block.parentElement!;
        const label = row.querySelector<HTMLElement>(".truncate")!;
        const cut = [label, ...button.querySelectorAll<HTMLElement>(".truncate")]
          .filter((node) => node.scrollWidth > node.clientWidth).map((node) => node.textContent);
        const a = label.getBoundingClientRect();
        const b = button.getBoundingClientRect();
        const c = block.getBoundingClientRect();
        return { inner, width: c.width, below: c.top >= Math.max(a.bottom, b.bottom) - 1, sameLine: Math.abs(a.top + a.bottom - b.top - b.bottom) / 2, cut };
      }, control);
      expect(seen.width, `${control}: the gloss is as wide as the row`).toBeCloseTo(seen.inner, 0);
      expect(seen.below, `${control}: the gloss is under the control`).toBe(true);
      expect(seen.sameLine, `${control}: name and control are centred on one line`).toBeLessThanOrEqual(1);
      expect(seen.cut, `${control}: nothing on the line is cut`).toEqual([]);
    }
  });
});

test.describe("with no room beside the menu", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: false, isMobile: false });

  test("MENU-02c: the level steps inside, same width, and «‹» leads back", async ({ page }) => {
    test.info().annotations.push({ type: "spec", description: "MENU-02" });
    await openMenu(page);
    const box = (await menu(page).boundingBox())!;
    await item(page, "move").click();
    const inside = level(page, "move");
    await expect(inside).toHaveAttribute("data-level", "inside");
    await expect(item(page, "move")).toBeHidden();
    const now = (await menu(page).boundingBox())!;
    expect(now.width).toBe(box.width);
    expect(await menu(page).evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(0);
    await expect(inside.getByTestId("level-back")).toHaveText("Sposta");
    await inside.getByTestId("level-back").click();
    await expect(inside).toHaveCount(0);
    await expect(item(page, "move")).toBeFocused();
    // Escape is the same step back.
    await item(page, "colour").click();
    await expect(level(page, "colour")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(level(page, "colour")).toHaveCount(0);
    await expect(menu(page)).toBeVisible();
  });
});

test.describe("with a finger on a phone", () => {
  test.use({ viewport: { width: 375, height: 812 }, hasTouch: true, isMobile: true });

  test("MENU-02d: held, tapped in, tapped back: the levels need no hover", async ({ page }) => {
    test.info().annotations.push({ type: "spec", description: "MENU-02" });
    await goToApp(page);
    await expect(row(page)).toBeVisible({ timeout: 15_000 });
    // The list redraws its rows while it loads, and a redrawn row drops the
    // finger held on it: hold again until the menu is there.
    await expect(async () => {
      await longPress(page, `[role="treeitem"][aria-label="${LONG}"]`);
      await expect(menu(page)).toBeVisible({ timeout: 1_000 });
    }).toPass({ timeout: 20_000 });
    const width = (await menu(page).boundingBox())!.width;
    for (const id of ["colour", "move"]) {
      await item(page, id).tap();
      await expect(level(page, id)).toHaveAttribute("data-level", "inside");
      const box = (await menu(page).boundingBox())!;
      expect(box.width, `${id}: one width`).toBe(width);
      expect(box.x).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width).toBeLessThanOrEqual(375);
      const back = level(page, id).getByTestId("level-back");
      expect((await back.boundingBox())!.height, "the way back is a target for a finger").toBeGreaterThanOrEqual(44);
      await back.tap();
      await expect(level(page, id)).toHaveCount(0);
      await expect(item(page, id)).toBeVisible();
    }
  });
});

for (const viewport of [{ width: 375, height: 812 }, { width: 768, height: 1024 }, { width: 1440, height: 900 }, { width: 3440, height: 1440 }]) {
  test(`MENU-01c: the project menu holds its form in 320 px at ${viewport.width}`, async ({ page, request }, testInfo) => {
    test.info().annotations.push({ type: "spec", description: "MENU-01" });
    const scene = await seedScene(request, `${canonicalTmpRoot()}/e2e-menu-width-${Date.now().toString(36)}`);
    try {
      await openSceneInSidebar(request, scene);
      await page.setViewportSize(viewport);
      await goToApp(page);
      await projectRow(page, "acme-web").click({ button: "right" });
      const limit = page.getByTestId("project-quota-limit");
      await expect(limit).toBeVisible({ timeout: 15_000 });
      const panel = page.locator(".glass-surface").filter({ has: limit });
      // The default profile, the row that used to set the width, has arrived.
      await expect(panel.getByText("Profilo predefinito")).toBeVisible();
      await expect.poll(async () => (await panel.boundingBox())!.width).toBe(320);
      expect(await panel.evaluate((el) => el.scrollWidth - el.clientWidth), "no row spills out").toBeLessThanOrEqual(0);
      const cut = await limit.locator(".truncate").evaluateAll((els) => els.filter((el) => el.scrollWidth > el.clientWidth).map((el) => el.textContent));
      expect(cut, "every step of the limit is read whole").toEqual([]);
      // The mark sits on the checked step, on whichever line it is.
      for (const step of ["75%", "10%"]) {
        const radio = limit.getByRole("radio", { name: step, exact: true });
        await radio.click();
        await expect(radio).toHaveAttribute("aria-checked", "true");
        await expect.poll(async () => {
          const mark = (await limit.locator("> span").boundingBox())!;
          const on = (await radio.boundingBox())!;
          return Math.max(Math.abs(mark.x - on.x), Math.abs(mark.y - on.y), Math.abs(mark.height - on.height));
        }, { message: `the mark is on ${step}` }).toBeLessThanOrEqual(1);
      }
      const box = (await panel.boundingBox())!;
      expect(box.x).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width).toBeLessThanOrEqual(viewport.width);
      await page.screenshot({ path: testInfo.outputPath(`project-menu-${viewport.width}.png`) });
    } finally {
      await scene.cleanup(request);
    }
  });
}

test.describe("over a native web page", () => {
  test.use({ viewport: { width: 1440, height: 900 } });

  // In the desktop app the page of a browser pane is a native view, painted
  // above any HTML whatever its z-index. The pane steps aside (a still, the view
  // parked off screen) for an overlay that crosses it: the level has to count.
  test("MENU-02e: the level beside the menu parks the page it covers, and closing gives it back", async ({ page, request }, testInfo) => {
    test.info().annotations.push({ type: "spec", description: "MENU-02" });
    const ctx = `menu-native-${Date.now()}`;
    await fakeTauriShell(page, () => {
      const seen = window as unknown as { __bounds: { x: number }[] };
      seen.__bounds = [];
      return (cmd: string, args?: unknown) => {
        if (cmd === "browser_set_bounds") seen.__bounds.push(args as { x: number });
        if (cmd === "browser_devtools_open") return Promise.resolve(false);
        if (cmd.startsWith("browser_take_") || cmd === "browser_download_progress") return Promise.resolve([]);
        return Promise.resolve(null);
      };
    });
    // The page has an address: an empty tab is HTML, with no native view.
    const native = `browser:${ctx}`;
    await seedPaneStore(request, () => ({
      panes: {
        [native]: { id: native, type: "browser", title: "Listino", url: "https://example.com/" },
        [topics[0]!]: { id: topics[0]!, type: "chat", title: LONG },
      },
      groups: { "group:default": { id: "group:default", paneIds: [native, topics[0]!], splitRatio: 1, splitAxis: "horizontal" } },
      projects: {},
      groupOrder: ["group:default"],
      closedStack: [],
    }));
    await goToApp(page);
    const slot = page.locator(`[data-native-browser-slot]`).first();
    await expect(slot).toBeVisible({ timeout: 15_000 });
    const lastX = () => page.evaluate(() => (window as unknown as { __bounds: { x: number }[] }).__bounds.at(-1)?.x ?? null);
    await expect.poll(lastX, { message: "the native page is on screen", timeout: 15_000 }).toBeGreaterThan(0);

    // At the left edge of the row: the menu stays over the column.
    await row(page).click({ button: "right", position: { x: 6, y: 8 } });
    await expect(menu(page)).toBeVisible();
    const pane = (await slot.boundingBox())!;
    const first = (await menu(page).boundingBox())!;
    expect(first.x + first.width, "the menu alone does not reach the page").toBeLessThanOrEqual(pane.x);
    expect(await lastX(), "a menu beside the page leaves it alone").toBeGreaterThan(0);

    for (const id of ["colour", "move"]) {
      await item(page, id).hover();
      await expect(level(page, id)).toBeVisible();
      const box = (await level(page, id).boundingBox())!;
      expect(box.x + box.width, `${id}: the level crosses the page`).toBeGreaterThan(pane.x);
      await expect.poll(lastX, { message: `${id}: the page is parked` }).toBeLessThan(-1000);
      if (id === "move") await page.screenshot({ path: testInfo.outputPath("level-over-native-page.png") });
    }
    // One step back: only the menu is left, and the page returns.
    await page.keyboard.press("Escape");
    await expect(level(page, "move")).toHaveCount(0);
    await expect(menu(page)).toBeVisible();
    await expect.poll(lastX, { message: "the page is back" }).toBeGreaterThan(0);
  });
});

test("MENU-03: a pinned chat is renamed on its tile", async ({ page, request }) => {
  test.info().annotations.push({ type: "spec", description: "MENU-03" });
  const topic = await createTopic(request, "Listino di primavera");
  topics.push(topic.id);
  await resetPaneStore(request, [topic.id]);
  const state = { pinnedItems: [topic.id], viewMode: "timeline", showArchived: false };
  await request.put("/api/ui-state/sidebar-state", { data: state });
  await page.addInitScript((s) => localStorage.setItem("topics-sidebar-state", s), JSON.stringify(state));
  await goToApp(page);
  const pinned = page.getByTestId("sidebar-pinned-section");
  const tile = (name: string) => pinned.locator(`[data-testid="pinned-tile"][aria-label="${name}"]`);
  const field = pinned.getByTestId("rename-field");
  const rename = async (name: string) => {
    await tile(name).click({ button: "right" });
    await page.getByRole("menuitem", { name: "Rinomina" }).click();
    await expect(page.getByRole("menu")).toHaveCount(0);
    await expect(field).toBeFocused();
    await expect(field).toHaveValue(name);
  };
  await expect(tile("Listino di primavera")).toBeVisible({ timeout: 15_000 });
  const before = (await tile("Listino di primavera").boundingBox())!;

  // The field is on the tile, and the tile does not move.
  await rename("Listino di primavera");
  const box = (await field.boundingBox())!;
  expect(await tile("Listino di primavera").boundingBox()).toEqual(before);
  expect(box.x).toBeGreaterThanOrEqual(before.x);
  expect(box.x + box.width).toBeLessThanOrEqual(before.x + before.width);
  expect(box.y).toBeGreaterThanOrEqual(before.y);
  expect(box.y + box.height).toBeLessThanOrEqual(before.y + before.height);

  // Escape puts the old name back, Enter and leaving the field save.
  await page.keyboard.type("mai salvato");
  await page.keyboard.press("Escape");
  await expect(field).toHaveCount(0);
  await expect(tile("Listino di primavera")).toBeVisible();
  await rename("Listino di primavera");
  await page.keyboard.type("Listino d'estate");
  await page.keyboard.press("Enter");
  await expect(tile("Listino d'estate")).toBeVisible();
  await rename("Listino d'estate");
  await page.keyboard.type("Listino d'autunno");
  await field.blur();
  await expect(tile("Listino d'autunno")).toBeVisible();
  await expect.poll(async () => (await (await request.get(`/api/topics/${topic.id}`)).json()).topic.name).toBe("Listino d'autunno");
});
