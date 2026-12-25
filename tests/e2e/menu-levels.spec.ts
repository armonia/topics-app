/**
 * The levels of a menu: one width through all of them, opened on the way of the
 * pointer, and a way back one step at a time.
 *
 * @covers MENU-01 @covers MENU-02 @covers MENU-03
 */
import { mkdirSync } from "node:fs";
import { test, expect, type Locator, type Page } from "@playwright/test";
import { hermetic } from "./fixtures/hermetic";
import { cleanupAll, createTopic, deleteTask, resetPaneStore, seedPaneStore } from "./helpers/api-fixtures";
import { goToApp } from "./helpers";
import { expectConstantWidth } from "./helpers/menu-width";
import { openUserMenuLevel } from "./helpers/user-menu";
import { fakeTauriShell } from "./helpers/fake-tauri-shell";
import { openProjectUsage } from "./helpers/project-usage-level";
import { longPress } from "./helpers/long-press";
import { projectRow } from "./helpers/project-row";
import { openSceneInSidebar, seedScene } from "./helpers/shot-scene";
import { canonicalTmpRoot, E2E_BASE } from "./helpers/test-server";
import { removeTmpDir } from "./helpers/file-project";
import { projectIdForPath } from "../../shared/board";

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
  // The straight line really does run over the row below, slower than the 100 ms
  // after which that row would open its own level.
  const steps = 24;
  let over = 0;
  // A pause of 300 ms on the way means «I stopped here» and the level goes,
  // rightly. A loaded machine makes that pause by itself: such a walk is not the
  // gesture under test, and it is walked again.
  await expect(async () => {
    await page.mouse.move(start.x, start.y);
    await expect(level(page, "layout")).toBeVisible();
    let entered = 0;
    let last = Date.now();
    let pause = 0;
    over = 0;
    for (let i = 1; i <= steps; i++) {
      const x = start.x + ((end.x - start.x) * i) / steps;
      const y = start.y + ((end.y - start.y) * i) / steps;
      await page.mouse.move(x, y);
      pause = Math.max(pause, Date.now() - last);
      last = Date.now();
      if (y > crossed.y && y < crossed.y + crossed.height && x < crossed.x + crossed.width) {
        entered ||= last;
        over = last - entered;
      }
      // A hand takes a few frames per step: without them the path is a teleport.
      await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    }
    expect(pause, "ms between two moves").toBeLessThan(200);
  }).toPass({ timeout: 30_000 });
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
    await longPress(page, `[role="treeitem"][aria-label="${LONG}"]`);
    await expect(menu(page)).toBeVisible();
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

  test("MENU-02g: a card that arrives while the finger is down does not cost the menu", async ({ page, request }) => {
    test.info().annotations.push({ type: "spec", description: "MENU-02" });
    const path = `${canonicalTmpRoot()}/e2e-menu-held-${Date.now()}`;
    mkdirSync(path, { recursive: true });
    const board = projectIdForPath(path);
    let card = "";
    try {
      await goToApp(page);
      await expect(row(page)).toBeVisible({ timeout: 15_000 });
      const chip = row(page).getByTestId("topic-cards-chip");
      await expect(chip).toHaveCount(0);
      const held = longPress(page, `[role="treeitem"][aria-label="${LONG}"]`, { until: chip, ms: 750 });
      await expect(row(page)).toHaveAttribute("data-pressing", "true");
      const made = await request.post(`${E2E_BASE}/api/boards/${board}/tasks`, { data: { text: "Rivedere i grafici", status: "review", originTopicId: topics[0] } });
      expect(made.ok(), await made.text()).toBe(true);
      card = ((await made.json()) as { id: string }).id;
      await held;
      await expect(menu(page)).toBeVisible();
    } finally {
      if (card) await deleteTask(request, board, card);
      removeTmpDir(path);
    }
  });
});

for (const viewport of [{ width: 375, height: 812 }, { width: 768, height: 1024 }, { width: 1440, height: 900 }, { width: 3440, height: 1440 }]) {
  test(`MENU-01c: the project menu and its level are 320 px wide and inside the window at ${viewport.width}`, async ({ page, request }, testInfo) => {
    test.info().annotations.push({ type: "spec", description: "MENU-01" });
    const scene = await seedScene(request, `${canonicalTmpRoot()}/e2e-menu-width-${Date.now().toString(36)}`);
    try {
      await openSceneInSidebar(request, scene);
      await page.setViewportSize(viewport);
      await goToApp(page);
      await projectRow(page, "acme-web").click({ button: "right" });
      const menu = page.locator(".glass-surface").filter({ has: page.getByTestId("project-usage") });
      await expect(menu).toBeVisible();
      // Commands only: nothing of the form lies under them, and the menu is whole.
      await expect(menu.getByRole("radio")).toHaveCount(0);
      await expect(menu.getByRole("combobox")).toHaveCount(0);
      const whole = async (l: Locator) => l.evaluate((el) => { const b = el.getBoundingClientRect(); return el.scrollHeight - el.clientHeight <= 1 && b.top >= 0 && b.bottom <= window.innerHeight; });
      await expect.poll(() => whole(menu), { message: "the menu is all in view" }).toBe(true);
      expect((await menu.boundingBox())!.width).toBe(320);
      await page.screenshot({ path: testInfo.outputPath(`project-menu-closed-${viewport.width}.png`) });
      const level = await openProjectUsage(page);
      const limit = page.getByTestId("project-quota-limit");
      const panel = page.locator(".glass-surface").filter({ has: limit });
      await expect(level).toBeVisible();
      // The default profile, the row that used to set the width, has arrived.
      await expect(panel.getByText("Profilo predefinito")).toBeVisible();
      await expect.poll(() => whole(panel), { message: "the level is all in view, beside the menu or in its place" }).toBe(true);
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

test("MENU-01h: on the phone, a level opened from a menu that rose from the bottom takes the height it needs, and gives it back", async ({ browser, request }) => {
  test.info().annotations.push({ type: "spec", description: "MENU-01" });
  const scene = await seedScene(request, `${canonicalTmpRoot()}/e2e-menu-rise-${Date.now().toString(36)}`);
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  const page = await context.newPage();
  try {
    await openSceneInSidebar(request, scene);
    await goToApp(page);
    const toggle = page.getByTestId("project-toggle-acme-web");
    await expect(toggle).toBeVisible({ timeout: 20_000 });
    // As from a row at the foot of the list.
    await toggle.evaluate((el) => el.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 60, clientY: 700 })));
    const panel = page.locator(".glass-surface").filter({ has: page.getByTestId("project-usage") });
    await expect(panel).toBeVisible();
    const rows = await panel.boundingBox();
    expect(rows!.y + rows!.height, "it opened upward").toBeLessThanOrEqual(701);
    await openProjectUsage(page);
    await expect.poll(() => panel.evaluate((el) => {
      const b = el.getBoundingClientRect();
      return { hidden: Math.max(0, el.scrollHeight - el.clientHeight - 1), inside: b.top >= 0 && b.bottom <= window.innerHeight };
    })).toEqual({ hidden: 0, inside: true });
    await page.getByTestId("level-back").click();
    await expect.poll(() => panel.boundingBox(), { message: "the rows are back where they were" }).toEqual(rows);
  } finally {
    await context.close();
    await scene.cleanup(request);
  }
});

// What the project is among the others: what the menu offers for it hangs on that.
const FAMILIES = {
  alone: { late: [/incognito/i, /^Accorpa/] },
  "nothing to merge into": { late: [/incognito/i] },
  "merged under a parent": { late: [/incognito/i, /^Separa da acme-suite/, /^Togli da acme-suite/] },
  "one of forty": { late: [/incognito/i, /^Accorpa/] },
  "a parent of three": { late: [/incognito/i, /^Separa acme-uno/, /^Separa acme-due/, /^Separa acme-tre/] },
} as const;
type Family = keyof typeof FAMILIES;

function projectRows(path: string, family: Family) {
  const root = path.replace(/\/[^/]+$/, "");
  const row = (id: string, parentId: string | null = null) => ({ id, name: id, path: `${root}/${id}`, archived: false, incognito: false, mergeMode: "accorpa", parentId });
  const own = (parentId: string | null = null) => ({ ...row("acme-own", parentId), name: "acme-web", path });
  if (family === "alone") return [own(), row("acme-altro")];
  if (family === "one of forty") return [own(), ...Array.from({ length: 40 }, (_, i) => row(`acme-${i + 1}`))];
  if (family === "merged under a parent") return [own("acme-suite"), row("acme-suite")];
  if (family === "a parent of three") return [own(), ...["acme-uno", "acme-due", "acme-tre"].map((id) => row(id, "acme-own"))];
  return [own()];
}

// The reads the project menu makes on opening are held until `release`.
// `finder`: Topics in the desktop shell, with the two Finder entries in.
async function openProjectMenuWithLateRows(page: Page, path: string, { finder = true, family = "alone" as Family } = {}) {
  if (finder) await fakeTauriShell(page, () => (cmd: string) => {
    if (cmd === "browser_devtools_open") return Promise.resolve(false);
    if (cmd.startsWith("browser_take_") || cmd === "browser_download_progress") return Promise.resolve([]);
    return Promise.resolve(null);
  });
  let release = () => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  await page.route("**/api/projects/quota-limit?*", async (route) => { await held; await route.continue(); });
  await goToApp(page);
  await page.route("**/api/projects", async (route) => {
    await held;
    await route.fulfill({ json: { projects: projectRows(path, family) } });
  });
  await projectRow(page, "acme-web").click({ button: "right" });
  const usage = page.getByTestId("project-usage");
  await expect(usage).toBeVisible({ timeout: 15_000 });
  await expect(page.getByTestId("project-reveal")).toHaveCount(finder ? 1 : 0);
  return { panel: page.locator(".glass-surface").filter({ has: usage }), release: () => release() };
}

const LATE_CASES: ReadonlyArray<readonly [number, boolean, Family]> = [
  [900, true, "alone"], [900, false, "alone"], [700, true, "alone"], [700, false, "alone"],
  [900, true, "nothing to merge into"], [900, true, "merged under a parent"], [900, true, "a parent of three"],
];
for (const [height, finder, family] of LATE_CASES) {
  test(`MENU-01d: rows that arrive late are added at the end of the project menu, 1440x${height}${finder ? ", with the Finder entries" : ""}, ${family}`, async ({ page, request }) => {
    test.info().annotations.push({ type: "spec", description: "MENU-01" });
    const scene = await seedScene(request, `${canonicalTmpRoot()}/e2e-menu-late-${Date.now().toString(36)}`);
    try {
      await openSceneInSidebar(request, scene);
      await page.setViewportSize({ width: 1440, height });
      const { panel, release } = await openProjectMenuWithLateRows(page, scene.dirOf("acme-web"), { finder, family });
      // Opened again where it fits by 10 px: one more row would be too many there.
      // Taller than the window, it stands on the top margin from the start.
      const tall = (await panel.boundingBox())!.height;
      const y = Math.max(8, Math.floor(height - 8 - tall - 10));
      await page.keyboard.press("Escape");
      await expect(panel).toHaveCount(0);
      await projectRow(page, "acme-web").evaluate((el, p) => {
        el.dispatchEvent(new MouseEvent("contextmenu", { clientX: 40, clientY: p, bubbles: true, cancelable: true }));
      }, y);
      await expect(panel).toBeVisible();
      const at = () => panel.evaluate((el) => { const r = el.getBoundingClientRect(); return { top: r.top, left: r.left }; });
      const opened = await at();
      expect(opened, "it opens at the pointer").toEqual({ top: y, left: 40 });
      // Every entry and section with its place inside the menu: a late one that
      // comes in between puts another entry where «Archive» was.
      const rows = () => panel.evaluate((el) => {
        const top = el.getBoundingClientRect().top - el.scrollTop;
        return [...el.querySelectorAll('button:not([role="combobox"]), h3')].map((row) => `${Math.round(row.getBoundingClientRect().top - top)} ${row.textContent!.trim()}`);
      });
      const before = await rows();
      expect(before.some((row) => / Archivia/.test(row)), "«Archive» is one of them").toBe(true);
      release();
      const late = FAMILIES[family].late;
      for (const name of late) await expect(panel.getByRole("button", { name })).toBeEnabled();
      const after = await rows();
      expect(after.slice(0, before.length), "no row already drawn moves or changes").toEqual(before);
      expect(after.length - before.length, "and the late ones are all below, nothing else").toBe(late.length);
      expect(await panel.locator('button:disabled:not([role="combobox"])').count(), "no entry that cannot be pressed").toBe(0);
      expect(await at(), "an open menu stays where it opened").toEqual(opened);
      const box = (await panel.boundingBox())!;
      expect(box.y + box.height, "it ends inside the window").toBeLessThanOrEqual(height);
      // What does not fit is reached by scrolling the menu itself.
      const last = panel.getByRole("button", { name: late[late.length - 1] });
      await last.scrollIntoViewIfNeeded();
      await expect(last).toBeInViewport({ ratio: 1 });
      expect(await at(), "nor does scrolling it").toEqual(opened);
    } finally {
      await scene.cleanup(request);
    }
  });
}

test("MENU-01g: a hub that answers with the project's level open moves nothing in it, and is there the next time", async ({ page, request }) => {
  test.info().annotations.push({ type: "spec", description: "MENU-01" });
  const scene = await seedScene(request, `${canonicalTmpRoot()}/e2e-menu-hub-${Date.now().toString(36)}`);
  try {
    await openSceneInSidebar(request, scene);
    let answer = () => {};
    const hub = new Promise<void>((resolve) => { answer = resolve; });
    await page.route("**/api/hub-live", async (route) => {
      await hub;
      // Dated ahead: the test server has no hub, and its own frames say so.
      await route.fulfill({ json: { projects: { at: Date.now() + 3_600_000, data: { projects: [{ name: "acme-web", state: "frenato", total: 12, claude: 12 }] } } } }); // allow-italian: the hub's state value
    });
    const { panel, release } = await openProjectMenuWithLateRows(page, scene.dirOf("acme-web"), { finder: false });
    release();
    const level = await openProjectUsage(page);
    const section = level.getByTestId("project-hub-menu");
    await expect(section).toHaveCount(0);
    const archive = panel.getByRole("button", { name: /^Archivia/ });
    const at = async () => [await archive.boundingBox(), await level.getByTestId("project-quota-limit").boundingBox()];
    await expect(page.getByTestId("project-quota-proposal")).toBeAttached();
    const before = await at();
    answer();
    // The row's own mark says the hub has been heard.
    await expect(page.getByTestId("project-hub-mark")).toBeAttached();
    expect(await at(), "nothing already drawn moves").toEqual(before);
    await page.keyboard.press("Escape");
    await expect(level).toHaveCount(0);
    await openProjectUsage(page);
    await expect(section).toHaveCount(1);
  } finally {
    await scene.cleanup(request);
  }
});

test("MENU-01f: in «Sposta» the projects that arrive late are added after what is already listed", async ({ page, request }) => {
  test.info().annotations.push({ type: "spec", description: "MENU-01" });
  const stamp = Date.now().toString(36);
  const scene = await seedScene(request, `${canonicalTmpRoot()}/e2e-menu-move-${stamp}`, [
    { name: "acme-web", chats: [`Firma ${stamp} della release`] },
    { name: `studio-${stamp}`, chats: ["Piano del rilascio"] },
  ]);
  try {
    await openSceneInSidebar(request, scene);
    let release = () => {};
    const held = new Promise<void>((resolve) => { release = resolve; });
    // By name alone it would take the first place.
    await page.route("**/api/all-boards/projects", async (route) => {
      await held;
      await route.fulfill({ json: { projects: [{ projectId: "a-late", name: `a-late-${stamp}`, path: `${scene.root}/a-late` }] } });
    });
    await goToApp(page);
    await page.getByRole("treeitem", { name: scene.mainChat.name, exact: true }).first().click({ button: "right" });
    await item(page, "move").click();
    const list = page.getByTestId("chat-move-menu");
    await expect(list.getByRole("menuitem", { name: "Fuori dai progetti" })).toBeVisible();
    // The list stops at 12: narrowed, it does not depend on the projects of other specs.
    await list.getByRole("textbox").fill(stamp);
    await expect(list.getByRole("menuitem", { name: `studio-${stamp}`, exact: true })).toBeVisible();
    const rows = () => list.evaluate((el) => {
      const top = el.getBoundingClientRect().top;
      return [...el.querySelectorAll('[role="menuitem"]')].map((row) => `${Math.round(row.getBoundingClientRect().top - top)} ${row.textContent!.trim()}`);
    });
    const before = await rows();
    release();
    await expect(list.getByRole("menuitem", { name: `a-late-${stamp}` })).toBeAttached();
    const after = await rows();
    expect(after.slice(0, before.length), "no row already listed moves").toEqual(before);
    expect(after.at(-1)).toContain(`a-late-${stamp}`);
  } finally {
    await scene.cleanup(request);
  }
});

// The lowest contrast among the texts of a menu, with the worst thing behind it.
function weakestText(panel: Locator, behind: string) {
  return panel.evaluate((el, ground) => {
    const ctx = document.createElement("canvas").getContext("2d", { willReadFrequently: true })!;
    // Painted one over the other, as the page does: whatever the colour syntax.
    const paint = (colors: string[]) => {
      for (const c of [ground, ...colors]) { ctx.fillStyle = c; ctx.fillRect(0, 0, 1, 1); }
      return [...ctx.getImageData(0, 0, 1, 1).data].slice(0, 3);
    };
    const lum = (rgb: number[]) => {
      const [r, g, b] = rgb.map((v) => (v / 255 <= 0.04045 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4));
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    };
    let worst = { ratio: Infinity, text: "" };
    const walk = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    while (walk.nextNode()) {
      const node = walk.currentNode.parentElement!;
      if (!walk.currentNode.textContent!.trim() || node.closest(":disabled, [aria-disabled=true]")) continue;
      const grounds: string[] = [];
      for (let up: Element | null = node; up; up = up === el ? null : up.parentElement) grounds.unshift(getComputedStyle(up).backgroundColor);
      const [a, b] = [lum(paint(grounds)), lum(paint([...grounds, getComputedStyle(node).color]))].sort((x, y) => y - x);
      const ratio = (a + 0.05) / (b + 0.05);
      if (ratio < worst.ratio) worst = { ratio, text: walk.currentNode.textContent!.trim() };
    }
    return worst;
  }, behind);
}

for (const scheme of ["light", "dark"] as const) {
  test(`MENU-05: over the worst backdrop every text of the project menu reads, blur or not, ${scheme}`, async ({ page, request }) => {
    test.info().annotations.push({ type: "spec", description: "MENU-05" });
    const scene = await seedScene(request, `${canonicalTmpRoot()}/e2e-menu-ink-${Date.now().toString(36)}`);
    try {
      await openSceneInSidebar(request, scene);
      await page.emulateMedia({ colorScheme: scheme });
      await page.setViewportSize({ width: 1440, height: 900 });
      const { panel, release } = await openProjectMenuWithLateRows(page, scene.dirOf("acme-web"), { family: "a parent of three" });
      release();
      await expect(panel.getByRole("button", { name: /^Separa acme-tre/ })).toBeAttached();
      // The translucent window, which the app turns on by the host's system: this runner may be neither a Mac nor Windows.
      await page.evaluate(() => document.documentElement.classList.add("native-frost"));
      expect(await page.evaluate(() => document.documentElement.classList.contains("dark")), "in this theme").toBe(scheme === "dark");
      for (const behind of ["#000", "#fff"]) {
        const worst = await weakestText(panel, behind);
        expect(worst.ratio, `«${worst.text}» over ${behind}`).toBeGreaterThanOrEqual(4.5);
      }
    } finally {
      await scene.cleanup(request);
    }
  });
}

test("MENU-05b: a menu that goes on below its edge fades there until its end, a list inside it too", async ({ page, request }) => {
  test.info().annotations.push({ type: "spec", description: "MENU-05" });
  const scene = await seedScene(request, `${canonicalTmpRoot()}/e2e-menu-more-${Date.now().toString(36)}`);
  try {
    await openSceneInSidebar(request, scene);
    await page.setViewportSize({ width: 1440, height: 1400 });
    const { panel, release } = await openProjectMenuWithLateRows(page, scene.dirOf("acme-web"), { family: "one of forty" });
    release();
    const cover = () => panel.evaluate((el) => Number(getComputedStyle(el, "::after").opacity));
    const toEnd = (list: Locator) => list.evaluate((el) => { el.scrollTop = el.scrollHeight; });
    const merge = panel.getByTestId("project-family-merge");
    await expect(merge).toBeVisible();
    await expect.poll(cover, { message: "it is all in view" }).toBe(0);

    await page.setViewportSize({ width: 1440, height: 320 });
    await expect.poll(cover, { message: "it goes on below" }).toBe(1);
    await toEnd(panel);
    await expect.poll(cover, { message: "its end is in view" }).toBe(0);

    await merge.click();
    const choices = panel.getByTestId("project-family-choices");
    const masked = () => choices.evaluate((el) => getComputedStyle(el).maskImage !== "none");
    await expect.poll(masked, { message: "the list goes on below" }).toBe(true);
    await toEnd(choices);
    await expect.poll(masked, { message: "the end of the list is in view" }).toBe(false);
  } finally {
    await scene.cleanup(request);
  }
});

test("MENU-01e: the choices of the default profile are one column, and one thread runs down the left", async ({ page, request }) => {
  test.info().annotations.push({ type: "spec", description: "MENU-01" });
  const scene = await seedScene(request, `${canonicalTmpRoot()}/e2e-menu-thread-${Date.now().toString(36)}`);
  try {
    await openSceneInSidebar(request, scene);
    await page.setViewportSize({ width: 1440, height: 900 });
    const { release } = await openProjectMenuWithLateRows(page, scene.dirOf("acme-web"));
    release();
    const panel = await openProjectUsage(page);
    await expect(page.getByTestId("project-quota-proposal")).toBeAttached();
    const read = await panel.evaluate((el) => {
      const textLeft = (node: Element) => {
        const range = document.createRange();
        range.selectNodeContents(node);
        return range.getBoundingClientRect().left;
      };
      const profile = el.querySelector('[data-testid="session-defaults-project"]')!;
      const choices = [...profile.querySelectorAll('[role="combobox"]')];
      const boxes = choices.map((c) => c.getBoundingClientRect());
      return {
        x: boxes.map((b) => b.left),
        width: boxes.map((b) => b.width),
        sameLine: choices.map((c) => {
          const label = c.parentElement!.querySelector("span")!.getBoundingClientRect();
          const b = c.getBoundingClientRect();
          return label.right <= b.left && label.top < b.bottom && label.bottom > b.top;
        }),
        cut: choices.flatMap((c) => [...c.querySelectorAll("span")]).filter((t) => t.scrollWidth > t.clientWidth).map((t) => t.textContent),
        left: [
          textLeft(el.querySelector('[data-testid="project-quota-limit"]')!.previousElementSibling!),
          el.querySelector('[data-testid="project-quota-limit"]')!.getBoundingClientRect().left,
          textLeft(profile.querySelector("h3")!),
          ...choices.map((c) => textLeft(c.parentElement!.querySelector("span")!)),
        ],
      };
    });
    expect(read.x).toHaveLength(5);
    const spread = (v: number[]) => Math.max(...v) - Math.min(...v);
    expect(spread(read.x), `x of the choices: ${read.x}`).toBe(0);
    expect(spread(read.width), `width of the choices: ${read.width}`).toBe(0);
    expect(read.sameLine, "label on the left, choice on the right").toEqual([true, true, true, true, true]);
    expect(read.cut, "no choice is cut").toEqual([]);
    expect(spread(read.left), `left edges: ${read.left}`).toBe(0);
  } finally {
    await scene.cleanup(request);
  }
});

test("MENU-02f: the arrows reach every step of the limit, on both lines, and walk past without choosing", async ({ page, request }) => {
  test.info().annotations.push({ type: "spec", description: "MENU-02" });
  const scene = await seedScene(request, `${canonicalTmpRoot()}/e2e-menu-arrows-${Date.now().toString(36)}`);
  try {
    await openSceneInSidebar(request, scene);
    await goToApp(page);
    await projectRow(page, "acme-web").click({ button: "right" });
    await openProjectUsage(page);
    const limit = page.getByTestId("project-quota-limit");
    const step = (name: string) => limit.getByRole("radio", { name, exact: true });
    await expect(step("10%")).toHaveAttribute("aria-checked", "true", { timeout: 15_000 });
    const writes: unknown[] = [];
    page.on("request", (r) => { if (r.method() === "POST" && r.url().includes("/api/projects/quota-limit")) writes.push(r.postDataJSON().limit); });
    // From the control, through its second line, and out of it.
    await step("10%").focus();
    await page.keyboard.press("ArrowDown");
    await expect(step("75%")).toBeFocused();
    await page.keyboard.press("ArrowDown");
    await expect(page.getByRole("combobox", { name: "Motore" })).toBeFocused();
    expect(writes, "walking past chooses nothing").toEqual([]);
    // Right, pressed without waiting for the server, reaches them one by one.
    await page.keyboard.press("ArrowUp");
    await expect(step("10%")).toBeFocused();
    for (const name of ["20%", "30%", "40%", "50%", "75%", "100%", "Nessuno", "5%"]) {
      await page.keyboard.press("ArrowRight");
      await expect(step(name)).toBeFocused();
    }
    await expect(step("5%"), "the last choice is the one kept").toHaveAttribute("aria-checked", "true");
    expect(writes.at(-1)).toBe(5);
  } finally {
    await scene.cleanup(request);
  }
});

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
