/**
 * THE SIDEBAR HOLDS ITS SHAPE AND MOVES ONCE, measured frame by frame.
 *
 * Six complaints of 23/12 on the desktop column, each one a measurement here:
 * an open project changed its corners; the box, its rows, the arrow and what is
 * below each moved on a clock of their own; the scrollbar ran over the cards;
 * the first and last row of a pinned strip were 3 and 9px from the tiles
 * instead of 6; the header and the foot cut the rows on a straight edge; a chat
 * with no preview wrote its name above the middle of its row.
 *
 * The judgements live in `helpers/motion-contract.ts`, written for any surface.
 *
 * @covers LAYOUT-45
 */
import { test, expect, type Page } from "@playwright/test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createTopic, deleteTask, deleteTopic, resetPaneStore, resetProjectPanes, seedProjectInnerChats, seedProjectPane } from "./helpers/api-fixtures";
import { canonicalTmpDir, removeTmpDir } from "./helpers/file-project";
import { waitForLayoutSettled } from "./helpers/layout";
import { E2E_BASE } from "./helpers/test-server";
import { projectIdForPath as boardIdForPath } from "../../shared/board";
import { hermetic } from "./fixtures/hermetic";
import { COLUMN_GAP, ROW_INSET, TAB_BUTTON_PX } from "../../client/src/lib/selectionStyles";
import { armFrameProbe, readTimeline } from "./helpers/frame-probe";
import { expectEvenRhythm, expectFinalFirstFrame, expectHeld, expectOneMotion, expectScrollbarClear, expectScrollbarGrips, expectStableShape, longestFrame, sampleFrames, trip } from "./helpers/motion-contract";

hermetic(test);
test.use({
  viewport: { width: 1440, height: 900 },
  storageState: { cookies: [], origins: [{ origin: E2E_BASE, localStorage: [{ name: "app-settings", value: JSON.stringify({ tabsPosition: "side" }) }] }] },
  contextOptions: { reducedMotion: "no-preference" },
});

const SIDEBAR = '[aria-label="Topics sidebar"]';
/** The project the tests press, and the open one under it: its whole box has to travel. */
const TOP = "sito-armonia";
const LOWER = "crm-clienti";
const TOP_CHATS = ["Rifinire la landing", "Form contatti", "Prezzi in pagina", "Foto del team"];
const LOWER_CHATS = ["Import dei contatti", "Report mensile"];
const LAST = "Lista della spesa";
const root = canonicalTmpDir("e2e-sidebar-one-motion");
const paths: Record<string, string> = { [TOP]: join(root, TOP), [LOWER]: join(root, LOWER) };
const ids: Record<string, string> = {};
const extra: string[] = [];

const column = (page: Page) => page.locator(`${SIDEBAR} .sidebar-column`);
const shell = (page: Page, name: string) => page.locator(`${SIDEBAR} [data-project-shell]`).filter({ has: page.getByTestId(`project-toggle-${name}`) });
const arrow = (page: Page, name: string) => page.locator(`${SIDEBAR}`).getByTestId(`project-chevron-${name}`);
const chat = (page: Page, name: string) => page.locator(`${SIDEBAR} [role="treeitem"][aria-label="${name}"]`);

async function sidebarState(page: Page, pinned: string[] = []) {
  await page.request.put(`${E2E_BASE}/api/ui-state/sidebar-state`, {
    data: { viewMode: "timeline", showArchived: false, expandedNodes: [], pinnedItems: pinned, pinnedLayout: pinned.map((key) => ({ keys: [key], widths: [1] })) },
  });
}

async function setOpen(page: Page, name: string, open: boolean) {
  if ((await arrow(page, name).getAttribute("aria-expanded")) !== String(open)) await arrow(page, name).click();
  await expect(arrow(page, name)).toHaveAttribute("aria-expanded", String(open));
}

async function openColumn(page: Page) {
  await sidebarState(page);
  await page.goto("/");
  await expect(arrow(page, TOP)).toBeVisible({ timeout: 20_000 });
  await expect(chat(page, LAST)).toBeVisible();
  await setOpen(page, TOP, true);
  await setOpen(page, LOWER, true);
  for (const name of [...TOP_CHATS, ...LOWER_CHATS]) await expect(chat(page, name)).toBeVisible({ timeout: 20_000 });
  await page.mouse.move(1000, 500);
  await waitForLayoutSettled(page, SIDEBAR);
}

test.beforeAll(async ({ request }) => {
  for (const [name, chats] of [[TOP, TOP_CHATS], [LOWER, LOWER_CHATS]] as const) {
    mkdirSync(paths[name]!, { recursive: true });
    writeFileSync(join(paths[name]!, "package.json"), JSON.stringify({ name }));
    // One project of the two ships an icon: its name has a place of its own.
    if (name === LOWER) writeFileSync(join(paths[name]!, "favicon.svg"), '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><circle cx="8" cy="8" r="7" fill="#0a7"/></svg>');
    for (const c of chats) ids[c] = (await createTopic(request, c, { projectPath: paths[name]! })).id;
  }
  ids[LAST] = (await createTopic(request, LAST)).id;
});

test.beforeEach(async ({ request }) => {
  await resetPaneStore(request, [ids[LAST]!]);
  for (const [name, chats] of [[TOP, TOP_CHATS], [LOWER, LOWER_CHATS]] as const) {
    await resetProjectPanes(request, paths[name]!);
    await seedProjectPane(request, paths[name]!);
    await seedProjectInnerChats(request, paths[name]!, chats.map((c) => ids[c]!));
  }
  // Activity order, one write at a time: the oldest is last in the column.
  for (const name of [LAST, ...LOWER_CHATS, ...TOP_CHATS]) {
    await request.patch(`${E2E_BASE}/api/topics/${ids[name]}`, { data: { color: "#3366cc" } });
  }
});

test.afterAll(async ({ request }) => {
  await resetPaneStore(request, []).catch(() => {});
  for (const id of [...Object.values(ids), ...extra]) await deleteTopic(request, id).catch(() => {});
  removeTmpDir(root);
});

test.describe("sidebar: one shape, one motion", () => {
  test("a project keeps its corners, inset and width between open and closed", async ({ page }) => {
    await openColumn(page);
    await expectStableShape(shell(page, TOP), () => setOpen(page, TOP, false), "a closing project");
    await expectStableShape(shell(page, TOP), () => setOpen(page, TOP, true), "an opening project");
    // The box and its header are one form too: the corners a closed row shows are the open box's.
    const header = shell(page, TOP).locator("> :first-child");
    const radius = (el: Element) => getComputedStyle(el).borderTopLeftRadius;
    expect(await shell(page, TOP).evaluate(radius)).toBe(await header.evaluate(radius));
    // Selecting it is one more state, not one more shape: open, then closed.
    const select = async () => {
      await page.getByTestId(`project-toggle-${TOP}`).click();
      await expect(page.locator(`[data-testid="project-window"][data-project-path="${paths[TOP]}"]`)).toBeVisible({ timeout: 15_000 });
      await page.mouse.move(1000, 500);
    };
    await expectStableShape(shell(page, TOP), select, "a selected project");
    await expectStableShape(header, () => setOpen(page, TOP, false), "a selected project's row, closed");
    expect(await header.evaluate(radius), "the row's corner, 8px").toBe("8px");
  });

  test("a long name does not push a project's rows out of its card", async ({ page }) => {
    await openColumn(page);
    await page.addStyleTag({ content: `${SIDEBAR} [data-row-name] { letter-spacing: 12px; }` });
    await waitForLayoutSettled(page, SIDEBAR);
    const past = await shell(page, TOP).evaluate((el) => {
      const right = el.getBoundingClientRect().right;
      return Array.from(el.querySelectorAll(".project-rows .row-card")).map((r) => Math.round((right - r.getBoundingClientRect().right) * 10) / 10);
    });
    expect(past.length).toBe(TOP_CHATS.length);
    expect([...new Set(past)], "every row ends 4px inside the card").toEqual([4]);
  });

  test("closing and opening is one motion: box, rows, arrow, ground and everything below", async ({ page }) => {
    await openColumn(page);
    const follow = {
      box: { target: shell(page, TOP), read: "height" },
      ground: { target: shell(page, TOP), read: "groundOpacity" },
      arrow: { target: arrow(page, TOP).locator("[data-fold-chevron]"), read: "turn" },
      lowerIsland: { target: shell(page, LOWER), read: "top" },
      last: { target: chat(page, LAST), read: "top" },
    } as const;
    const rows = { rows: { selector: `${SIDEBAR} [data-project-shell]:has([data-testid="project-toggle-${TOP}"]) .project-rows`, read: "opacity" } } as const;
    const keys = [...Object.keys(follow), "rows"];

    expectOneMotion(await sampleFrames(follow, () => arrow(page, TOP).click(), { late: rows }), keys);
    await waitForLayoutSettled(page, SIDEBAR);
    expectOneMotion(await sampleFrames(follow, () => arrow(page, TOP).click(), { late: rows }), keys);
  });

  test("a project in front folds to the chat it shows, in the same one motion", async ({ page }) => {
    await openColumn(page);
    await page.locator(SIDEBAR).getByTestId(`project-toggle-${TOP}`).click();
    await waitForLayoutSettled(page, SIDEBAR);
    const follow = { box: { target: shell(page, TOP), read: "height" }, last: { target: chat(page, LAST), read: "top" }, arrow: { target: arrow(page, TOP).locator("[data-fold-chevron]"), read: "turn" } } as const;
    expectOneMotion(await sampleFrames(follow, () => arrow(page, TOP).click()), Object.keys(follow));
    await expect(shell(page, TOP).locator(".project-front .row-card")).toHaveCount(1);
    await waitForLayoutSettled(page, SIDEBAR);
    expectOneMotion(await sampleFrames(follow, () => arrow(page, TOP).click()), Object.keys(follow));
    await expect(shell(page, TOP).locator(".project-front")).toHaveCount(0);
  });

  test("the project's board chip keeps one shape while the project folds and opens", async ({ page, request }) => {
    // 24 cards to make, three rounds of the fold and a reload for each width.
    test.setTimeout(120_000);
    // Two numbers of two digits: beside the name one of them gives way where the font leaves no room for both.
    const board = boardIdForPath(paths[TOP]!);
    const made: string[] = [];
    try {
      for (let i = 0; i < 24; i++) {
        const review = i % 2 === 0;
        const res = await request.post(`${E2E_BASE}/api/boards/${board}/tasks`, { data: { text: `Rivedere la pagina ${i + 1}`, status: review ? "review" : "todo" } });
        expect(res.ok()).toBe(true);
        const { id } = (await res.json()) as { id: string };
        made.push(id);
        if (!review) expect((await request.post(`${E2E_BASE}/api/test/tasks/${id}/bind-topic`, { data: { topicId: ids[TOP_CHATS[0]!]!, dispatchState: "waiting" } })).ok()).toBe(true);
      }
      await openColumn(page);
      const chip = page.getByTestId(`project-board-${TOP}`);
      await expect(chip.locator("[data-count]").first()).toHaveAttribute("data-count", "12", { timeout: 20_000 });
      await waitForLayoutSettled(page, SIDEBAR);
      const between = { fold: 0, open: 0 };
      for (let round = 0; round < 3; round++) {
        for (const what of ["fold", "open"] as const) {
          const samples = await sampleFrames({ chip: { target: chip, read: "width" }, box: { target: shell(page, TOP), read: "height" } }, () => arrow(page, TOP).click());
          between[what] += trip(samples, "box")!.steps;
          expectHeld(samples, "chip");
        }
      }
      // Over the rounds, not in each: a slow runner paints two frames of one fold.
      for (const what of ["fold", "open"] as const) expect(between[what], `${what}: the project moved`).toBeGreaterThanOrEqual(3);
      // The dropdown says every number, short, at the width of its role. It is there when the chip hides one: in the
      // narrowest column, where no font has room for both (with both in sight a press opens the board).
      await page.evaluate(() => localStorage.setItem("app-settings", JSON.stringify({ ...JSON.parse(localStorage.getItem("app-settings") ?? "{}"), sidebarWidth: 248 })));
      await openColumn(page);
      await waitForLayoutSettled(page, SIDEBAR);
      await expect(chip.locator("[data-count]")).toHaveCount(1);
      await chip.click();
      const menu = page.getByTestId("project-board-menu");
      await expect(menu.getByTestId("project-board-menu-pending")).toHaveText("In attesa: 12");
      expect(Math.round((await menu.boundingBox())!.width)).toBe(232);
      // And inside the column, from its narrowest to where the row has room for
      // every number and the chip hides none.
      const inside: number[] = [];
      for (const width of [248, 300, 400]) {
        await page.evaluate((w) => localStorage.setItem("app-settings", JSON.stringify({ ...JSON.parse(localStorage.getItem("app-settings") ?? "{}"), sidebarWidth: w })), width);
        await openColumn(page);
        const col = (await page.locator(SIDEBAR).boundingBox())!;
        expect(Math.round(col.width), "the column took the width").toBe(width);
        await expect(chip.locator("[data-count]").first()).toHaveAttribute("data-count", "12", { timeout: 20_000 });
        if ((await chip.getAttribute("aria-expanded")) === null) continue;
        await chip.click();
        await expect(menu).toBeVisible();
        await waitForLayoutSettled(page, '[data-testid="project-board-menu"]');
        const box = (await menu.boundingBox())!;
        expect(box.x, `at ${width} it starts inside the column`).toBeGreaterThanOrEqual(col.x);
        expect(box.x + box.width, `at ${width} it ends inside the column`).toBeLessThanOrEqual(col.x + col.width);
        inside.push(width);
      }
      expect(inside, "the narrowest column has the dropdown").toContain(248);
      test.info().annotations.push({ type: "dropdown at", description: inside.join(", ") });
    } finally {
      for (const id of made) await deleteTask(request, board, id).catch(() => {});
    }
  });

  test("pressing again and again turns the motion back from where it is", async ({ page }) => {
    await openColumn(page);
    const last = { last: { target: chat(page, LAST), read: "top" } } as const;
    const full = trip(await sampleFrames(last, () => arrow(page, TOP).click()), "last")!;
    const span = Math.abs(full.to - full.from);
    const samples = await sampleFrames(last, async () => {
      // Dispatched in the page: five presses 70ms apart, whatever the runner's pace.
      await arrow(page, TOP).evaluate(async (el) => {
        for (let i = 0; i < 5; i++) {
          (el as HTMLElement).click();
          await new Promise((r) => setTimeout(r, 70));
        }
      });
    }, { ms: 1200 });
    const t = trip(samples, "last")!;
    expect(t.maxStep, `no jump on the way (${JSON.stringify(t)})`).toBeLessThanOrEqual(span * 0.5);
    // Odd presses from closed: open, exactly where the first open left it.
    expect(Math.abs(t.to - full.from), "ends where an open project puts it").toBeLessThanOrEqual(0.5);
  });

  test("three hundred rows open and close without a jump", async ({ page, request }) => {
    test.setTimeout(180_000);
    await Promise.all(Array.from({ length: 10 }, async (_, lane) => {
      for (let i = lane; i < 300; i += 10) extra.push((await createTopic(request, `Nota ${i + 1}`)).id);
    }));
    // The projects back on top: the press must not have to scroll the column to its button.
    for (const name of [LAST, ...LOWER_CHATS, ...TOP_CHATS]) {
      await request.patch(`${E2E_BASE}/api/topics/${ids[name]}`, { data: { color: "#3366cc" } });
    }
    await openColumn(page);
    const follow = { box: { target: shell(page, TOP), read: "height" }, last: { target: chat(page, LAST), read: "top" } } as const;
    for (const what of ["close", "open"]) {
      const samples = await sampleFrames(follow, () => arrow(page, TOP).click());
      const paced = samples.slice(1).map((s, i) => Math.round((s.t - samples[i]!.t) * 10) / 10);
      // eslint-disable-next-line no-console -- the pace is the measurement, read from the CI log
      console.log(`[frames ${what}] longest ${Math.round(longestFrame(samples))}ms: ${paced.join(" ")}`);
      test.info().annotations.push({ type: `frames-${what}`, description: `longest ${Math.round(longestFrame(samples))}ms of ${paced.length}: ${paced.join(" ")}` });
      expectOneMotion(samples, Object.keys(follow));
      await waitForLayoutSettled(page, SIDEBAR);
    }
  });

  test("a pinned project opens and closes in the same one motion", async ({ page }) => {
    await sidebarState(page, [`project:${paths[TOP]}`, ids[LAST]!]);
    await page.goto("/");
    const tiles = page.locator(`${SIDEBAR} [data-testid="pinned-tile"]`);
    await expect(tiles).toHaveCount(2, { timeout: 20_000 });
    await expect(arrow(page, LOWER)).toBeVisible();
    // Already in front: the press opens the strip and moves nothing else.
    await tiles.first().click();
    await expect(page.getByTestId("pinned-expansion").locator(".row-card")).toHaveCount(TOP_CHATS.length);
    await page.mouse.move(1000, 500);
    await waitForLayoutSettled(page, SIDEBAR);
    const follow = {
      nextTile: { target: tiles.nth(1), read: "top" },
      island: { target: shell(page, LOWER), read: "top" },
      arrow: { target: tiles.first().locator("[data-fold-chevron]"), read: "turn" },
    } as const;
    const rows = { rows: { selector: '[data-testid="pinned-expansion"]', read: "opacity" } } as const;
    for (const what of ["close", "open"]) {
      const samples = await sampleFrames(follow, () => tiles.first().click(), { late: rows });
      expectOneMotion(samples, [...Object.keys(follow), "rows"]);
      await expect(page.getByTestId("pinned-expansion")).toHaveCount(what === "close" ? 0 : 1);
      await waitForLayoutSettled(page, SIDEBAR);
    }
  });

  test.describe("reduced motion", () => {
    test.use({ contextOptions: { reducedMotion: "reduce" } });
    test("it lands at once", async ({ page }) => {
      await openColumn(page);
      const samples = await sampleFrames({ last: { target: chat(page, LAST), read: "top" }, arrow: { target: arrow(page, TOP).locator("[data-fold-chevron]"), read: "turn" } }, () => arrow(page, TOP).click(), { ms: 400 });
      for (const key of ["last", "arrow"]) expect(trip(samples, key)!.steps, `${key} has no intermediate frame`).toBe(0);
    });
  });
});

test.describe("sidebar: the first frame is the final one", () => {
  const watch = {
    noIcon: `${SIDEBAR} [data-testid="project-toggle-${TOP}"] [data-row-name="project"]`,
    withIcon: `${SIDEBAR} [data-testid="project-toggle-${LOWER}"] [data-row-name="project"]`,
  };
  test("names stand still from the first frame, and so does the one at the foot once known", async ({ page }) => {
    await armFrameProbe(page, watch);
    await page.addInitScript(() => {
      const said: string[] = [];
      const veils = new Set<string>();
      Object.assign(window, { __me: said, __veils: veils });
      const read = () => {
        const name = document.querySelector('[data-testid="identity-name"]')?.textContent;
        if (name && name !== said[said.length - 1]) said.push(name);
        const ground = document.querySelector(".sidebar-float-bottom > .sidebar-float-ground");
        if (ground && document.querySelector(".sidebar-column .row-card")) veils.add(getComputedStyle(ground).opacity);
        requestAnimationFrame(read);
      };
      requestAnimationFrame(read);
    });
    await openColumn(page);
    const first = await readTimeline(page, null);
    expectFinalFirstFrame(first, ["noIcon"]);
    // A device that never saw this icon: its name makes room for it once.
    expectFinalFirstFrame(first, ["withIcon"], 1);
    await expect(page.locator(watch.withIcon).locator("xpath=preceding-sibling::*[@data-row-glyph-slot]")).toHaveCount(1);

    await page.setViewportSize({ width: 1440, height: 360 });
    await page.reload();
    await expect(chat(page, LAST)).toBeVisible({ timeout: 20_000 });
    await waitForLayoutSettled(page, SIDEBAR);
    expectFinalFirstFrame(await readTimeline(page, null), ["noIcon", "withIcon"]);
    const said = await page.evaluate(() => (window as unknown as { __me: string[] }).__me);
    expect(said, "the foot says one name, the person's, from its first frame").toHaveLength(1);
    const veils = await page.evaluate(() => [...(window as unknown as { __veils: Set<string> }).__veils]);
    expect(veils, "rows under the foot from the start: its ground is there from the start").toEqual(["1"]);
  });
});

test.describe("sidebar: the column's margins and its floating bars", () => {
  test("the scroll position stays in the margin, shows on demand and moves nothing", async ({ page }) => {
    await openColumn(page);
    const cards = page.locator(`${SIDEBAR} .row-card`);
    const rail = page.locator(`${SIDEBAR} .sidebar-column + .scroll-rail`);
    const place = () => chat(page, LAST).evaluate((el) => { const r = el.getBoundingClientRect(); return [r.left, r.width]; });
    const before = await place();
    await expect(rail, "everything fits: no indicator").toHaveCSS("opacity", "0");
    await page.setViewportSize({ width: 1440, height: 360 });
    await expect(rail, "at rest it is not there").toHaveCSS("opacity", "0");
    await column(page).hover();
    await expect(rail).toHaveCSS("opacity", "1");
    expect(await place(), "the rows keep their place and width").toEqual(before);
    await expectScrollbarClear(rail.getByTestId("scroll-thumb"), cards, page.locator(SIDEBAR));
    const thumbTop = async () => (await rail.getByTestId("scroll-thumb").boundingBox())!.y;
    const from = await thumbTop();
    await column(page).evaluate((el) => { el.scrollTop = el.scrollHeight; });
    await expect.poll(thumbTop, { message: "it follows the scroll" }).toBeGreaterThan(from + 20);
    // A native bar would take its width out of the scroller.
    expect(await column(page).evaluate((el) => (el as HTMLElement).offsetWidth - el.clientWidth)).toBe(0);
  });

  test("the thumb is taken and dragged, the rail pages, and no card loses a click", async ({ page }) => {
    await openColumn(page);
    await page.setViewportSize({ width: 1440, height: 360 });
    const thumb = page.locator(`${SIDEBAR} .sidebar-column + .scroll-rail`).getByTestId("scroll-thumb");
    const box = (await page.locator(SIDEBAR).boundingBox())!;
    const edge = box.x + box.width;
    await waitForLayoutSettled(page, SIDEBAR);
    await expectScrollbarGrips(thumb, column(page), edge);
    expect((await page.locator(SIDEBAR).boundingBox())!.width, "the column was not resized").toBe(box.width);

    await column(page).evaluate((el) => { el.scrollTop = 0; });
    const rail = (await page.locator(`${SIDEBAR} .sidebar-column + .scroll-rail`).boundingBox())!;
    const top = () => column(page).evaluate((el) => el.scrollTop);
    await page.mouse.click(edge - 3, rail.y + rail.height - 4);
    await expect.poll(top, { message: "a click under the thumb pages down" }).toBeGreaterThan(20);
    await waitForLayoutSettled(page, SIDEBAR);
    const down = await top();
    await page.mouse.click(edge - 3, rail.y + 2);
    await expect.poll(top, { message: "a click over it pages up" }).toBeLessThan(down - 20);

    // Over the thumb the strip is the scrollbar's, not the resize line's.
    await column(page).evaluate((el) => { el.scrollTop = 0; });
    await page.mouse.move(edge - 2, rail.y + 12);
    const strip = page.locator(".edge-strip");
    await expect(strip).toHaveAttribute("data-on-thumb", "");
    await expect.poll(() => strip.evaluate((el) => getComputedStyle(el, "::after").opacity), { message: "no resize line" }).toBe("0");
    // The last pixel of a card still answers as the card.
    await column(page).evaluate((el) => { el.scrollTop = 0; });
    await waitForLayoutSettled(page, SIDEBAR);
    const card = (await shell(page, TOP).locator("> :first-child").boundingBox())!;
    const under = await page.evaluate(({ x, y }) => !!document.elementFromPoint(x, y)?.closest(".row-card"), { x: card.x + card.width - 1, y: card.y + card.height / 2 });
    expect(under, "the card is under the pointer up to its edge").toBe(true);
    // Away from the thumb the strip still resizes, from the margin too.
    await column(page).evaluate((el) => { el.scrollTop = 0; });
    await page.mouse.move(edge - 3, rail.y + rail.height - 4);
    await page.mouse.down();
    await page.mouse.move(edge + 40, rail.y + rail.height - 4, { steps: 5 });
    await page.mouse.up();
    await expect.poll(async () => (await page.locator(SIDEBAR).boundingBox())!.width).toBeGreaterThan(box.width + 30);
  });

  test("beside a native page the whole grip is inside the column", async ({ page }) => {
    await openColumn(page);
    await page.setViewportSize({ width: 1440, height: 360 });
    await waitForLayoutSettled(page, SIDEBAR);
    const box = (await page.locator(SIDEBAR).boundingBox())!;
    const edge = box.x + box.width;
    // A native page takes the mouse from the strip's outer half, over any z-index: a box that does the same.
    await page.evaluate((left) => {
      const slot = document.createElement("div");
      slot.dataset.nativeBrowserSlot = "";
      slot.style.cssText = `position:fixed;left:${left}px;top:0;width:400px;height:100vh;z-index:99999`;
      document.body.append(slot);
    }, edge);
    await column(page).hover();
    await expectScrollbarGrips(page.locator(`${SIDEBAR} .sidebar-column + .scroll-rail`).getByTestId("scroll-thumb"), column(page), edge - ROW_INSET);
    expect((await page.locator(SIDEBAR).boundingBox())!.width, "the column was not resized").toBe(box.width);
  });

  test("a pinned project's rows are one step from the tiles, above and below", async ({ page }) => {
    const key = `project:${paths[TOP]}`;
    await sidebarState(page, [key, ids[LAST]!]);
    await page.goto("/");
    const tiles = page.locator(`${SIDEBAR} [data-testid="pinned-tile"]`);
    await expect(tiles).toHaveCount(2, { timeout: 20_000 });
    await expect(page.getByTestId("sidebar-timeline")).toBeVisible();
    await waitForLayoutSettled(page, SIDEBAR);
    await tiles.first().click();
    const strip = page.getByTestId("pinned-expansion");
    await expect(strip.locator(".row-card")).toHaveCount(TOP_CHATS.length);
    await waitForLayoutSettled(page, SIDEBAR);
    await expectEvenRhythm(page.locator(`${SIDEBAR} [data-testid="pinned-tile"], ${SIDEBAR} [data-testid="pinned-expansion"] .row-card`), COLUMN_GAP, "tile, its rows, next tile");
    const rail = page.locator(`${SIDEBAR} [data-testid="pinned-expansion"] + .scroll-rail`);
    await page.setViewportSize({ width: 1440, height: 300 });
    await strip.hover();
    await expect(rail).toHaveCSS("opacity", "1");
    await expectScrollbarClear(rail.getByTestId("scroll-thumb"), strip.locator(".row-card"), page.locator(SIDEBAR));
  });

  test("rows in the column are one step apart, inside a project and out", async ({ page }) => {
    await openColumn(page);
    await expectEvenRhythm(shell(page, TOP).locator(".row-card"), COLUMN_GAP, "header and rows of an open project");
    await setOpen(page, TOP, false);
    await setOpen(page, LOWER, false);
    await waitForLayoutSettled(page, SIDEBAR);
    await expectEvenRhythm(page.locator(`${SIDEBAR} [data-testid="sidebar-timeline"] .row-card`), COLUMN_GAP, "closed projects, their chat in front, a lone chat");
  });

  test("header and foot float over the rows, and nobody can tell until one is under them", async ({ page }) => {
    await openColumn(page);
    const header = page.locator(`${SIDEBAR} .sidebar-float-top`);
    const foot = page.locator(`${SIDEBAR} .sidebar-float-bottom`);
    const veil = (bar: typeof header) => bar.locator(":scope > .sidebar-float-ground").evaluate((el) => { const cs = getComputedStyle(el); return { opacity: cs.opacity, radius: cs.borderTopLeftRadius, blur: cs.backdropFilter || cs.getPropertyValue("-webkit-backdrop-filter") }; });
    expect((await veil(header)).opacity, "nothing above: no ground").toBe("0");
    expect((await veil(foot)).opacity, "everything fits: no ground").toBe("0");

    await page.setViewportSize({ width: 1440, height: 360 });
    await expect.poll(async () => (await veil(foot)).opacity, { message: "rows under the foot" }).toBe("1");
    expect((await veil(header)).opacity, "still at the top").toBe("0");
    await column(page).evaluate((el) => { el.scrollTop = 60; });
    await expect.poll(async () => (await veil(header)).opacity, { message: "rows under the header" }).toBe("1");
    const drawn = await veil(header);
    expect(drawn.blur).toContain("blur");
    // The shape of a tab: its corners, the rows' inset on the sides, a tab's height in the header's row.
    const shape = await page.evaluate((s) => {
      const box = (sel: string) => document.querySelector(`${s} ${sel}`)!.getBoundingClientRect().toJSON() as DOMRect;
      return {
        head: box(".sidebar-float-top"), headGround: box(".sidebar-float-top > .sidebar-float-ground"),
        foot: box(".sidebar-float-bottom"), footGround: box(".sidebar-float-bottom > .sidebar-float-ground"),
        rowRadius: getComputedStyle(document.querySelector(`${s} .row-card`)!).borderTopLeftRadius,
      };
    }, SIDEBAR);
    expect(drawn.radius, "the corners of a row").toBe(shape.rowRadius);
    for (const [bar, ground] of [[shape.head, shape.headGround], [shape.foot, shape.footGround]] as const) {
      expect([ground.x - bar.x, bar.right - ground.right], "the rows' inset on both sides").toEqual([ROW_INSET, ROW_INSET]);
    }
    expect([shape.headGround.height, shape.headGround.y - shape.head.y]).toEqual([TAB_BUTTON_PX, (shape.head.height - TAB_BUTTON_PX) / 2]);
    expect([shape.footGround.y - shape.foot.y, shape.foot.bottom - shape.footGround.bottom]).toEqual([0, ROW_INSET]);

    // A row is clickable down to the edge of the shape and never under it, and nothing shows past the shape.
    const edge = shape.headGround.bottom;
    await column(page).evaluate((el, edge) => {
      el.scrollTop = 0;
      const row = Array.from(el.querySelectorAll(".row-card")).map((r) => r.getBoundingClientRect()).find((r) => r.height > 0 && r.top > edge + 20)!;
      el.scrollTop = row.top - (edge - 10);
    }, edge);
    const hit = (y: number) => page.evaluate(([x, y]) => {
      const el = document.elementFromPoint(x!, y!);
      return el?.closest(".sidebar-float") ? "bar" : el?.closest(".row-card") ? "row" : "other";
    }, [shape.head.x + shape.head.width / 2, y]);
    await expect.poll(() => hit(edge + 1), { message: "just under the shape" }).toBe("row");
    expect(await hit(edge - 1), "just inside the shape").toBe("bar");
    const clip = await page.locator(`${SIDEBAR} [data-testid="sidebar-topic-list"]`).evaluate((el) => getComputedStyle(el).clipPath);
    // Head and foot insets are both a ROW_INSET with the tabs at the side, so the value reads in its short form.
    expect(clip, "the list is cut at the far edges of the two shapes").toBe(`inset(${ROW_INSET}px 0px)`);
    // They pass under it, they do not stop at its edge.
    const behind = await page.evaluate((s) => {
      const bar = document.querySelector(`${s} .sidebar-float-top > .sidebar-float-ground`)!.getBoundingClientRect();
      return Array.from(document.querySelectorAll(`${s} .row-card`)).some((r) => { const b = r.getBoundingClientRect(); return b.height > 0 && b.top < bar.bottom - 4 && b.bottom > bar.top; });
    }, SIDEBAR);
    expect(behind, "a row is behind the header").toBe(true);

    await column(page).evaluate((el) => { el.scrollTop = el.scrollHeight; });
    await expect.poll(async () => (await veil(foot)).opacity, { message: "at the end nothing is under the foot" }).toBe("0");
    const end = await page.evaluate((s) => {
      const rows = Array.from(document.querySelectorAll(`${s} .sidebar-column .row-card`)).map((r) => r.getBoundingClientRect().bottom);
      return document.querySelector(`${s} .sidebar-float-bottom`)!.getBoundingClientRect().top - Math.max(...rows);
    }, SIDEBAR);
    expect(end, "the last row stops one step above the foot").toBeGreaterThanOrEqual(ROW_INSET - 0.5);
  });

  test("what sits on the header and the foot stays readable with rows under them", async ({ page, browserName }) => {
    await openColumn(page);
    await page.setViewportSize({ width: 1440, height: 360 });
    // Headless WebKit does not paint backdrop-filter, so the rows stay sharp under the ground: light holds even
    // so, dark is measured where the blur is drawn.
    for (const theme of browserName === "webkit" ? ["light"] : ["light", "dark"]) {
      await page.evaluate((t) => document.documentElement.classList.toggle("dark", t === "dark"), theme);
      // The buttons fade into the new theme, and a child starts fading again while its parent still does: an ink
      // read halfway is the old theme's colour on the new ground. Wait until nothing finite runs in the bars.
      await page.waitForFunction(() => !document.getAnimations().some((a) => a.playState === "running"
        && Number.isFinite(a.effect?.getComputedTiming().endTime)
        && (a.effect as KeyframeEffect).target?.closest(".sidebar-float")));
      await column(page).evaluate((el) => { el.scrollTop = 30; });
      await expect(page.locator(`${SIDEBAR} .sidebar-float-top > .sidebar-float-ground`)).toHaveCSS("opacity", "1");
      await expect(page.locator(`${SIDEBAR} .sidebar-float-bottom > .sidebar-float-ground`)).toHaveCSS("opacity", "1");
      const ink = await page.evaluate((s) => {
        const found: { kind: "icon" | "text"; name: string; color: string; box: number[] }[] = [];
        for (const bar of document.querySelectorAll(`${s} .sidebar-float`)) {
          for (const svg of bar.querySelectorAll("svg")) {
            const b = svg.getBoundingClientRect();
            // The 10px sparkline says what the figure beside it says.
            if (b.width && b.height !== 10) found.push({ kind: "icon", name: svg.closest("[aria-label]")?.getAttribute("aria-label") ?? "icon", color: getComputedStyle(svg).color, box: [b.x, b.y, b.width, b.height] });
          }
          const walk = document.createTreeWalker(bar, NodeFilter.SHOW_TEXT);
          for (let n = walk.nextNode(); n; n = walk.nextNode()) {
            const host = n.parentElement!;
            // The fps figure is left out: it turns warning red with the machine's load, its own colour on any ground.
            if (!n.nodeValue!.trim() || host.closest('.rounded-full, [data-testid="figure-fps"]') || !host.checkVisibility()) continue;
            const range = document.createRange();
            range.selectNodeContents(n);
            const b = range.getBoundingClientRect();
            if (b.width) found.push({ kind: "text", name: n.nodeValue!.trim(), color: getComputedStyle(host).color, box: [b.x, b.y, Math.min(b.width, host.getBoundingClientRect().width), b.height] });
          }
        }
        return found;
      }, SIDEBAR);
      expect(ink.length, "there is something to read").toBeGreaterThan(3);
      // Only the ground and what passes under it, at a few places of the scroll.
      const bare = await page.addStyleTag({ content: ".sidebar-float > :not(.sidebar-float-ground) { visibility: hidden !important }" });
      for (let top = 30; top <= 66; top += 6) {
        await column(page).evaluate((el, v) => { el.scrollTop = v; }, top);
        await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
        const png = (await page.screenshot({ scale: "css" })).toString("base64");
        const faint = await page.evaluate(async ({ png, ink }) => {
          const image = await createImageBitmap(await (await fetch(`data:image/png;base64,${png}`)).blob());
          const canvas = new OffscreenCanvas(image.width, image.height);
          const all = canvas.getContext("2d", { willReadFrequently: true })!;
          all.drawImage(image, 0, 0);
          const one = new OffscreenCanvas(1, 1).getContext("2d", { willReadFrequently: true })!;
          const lum = (c: ArrayLike<number>) => [0, 1, 2].map((i) => c[i]! / 255).map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4))
            .reduce((sum, v, i) => sum + v * [0.2126, 0.7152, 0.0722][i]!, 0);
          return ink.flatMap(({ kind, name, color, box }) => {
            const data = all.getImageData(box[0]!, box[1]!, Math.ceil(box[2]!), Math.ceil(box[3]!)).data;
            let worst = 99;
            for (let p = 0; p < data.length; p += 4) {
              // The ink as it lands on this pixel, its own alpha included.
              one.fillStyle = `rgb(${data[p]} ${data[p + 1]} ${data[p + 2]})`;
              one.fillRect(0, 0, 1, 1);
              one.fillStyle = color;
              one.fillRect(0, 0, 1, 1);
              const [a, b] = [lum(one.getImageData(0, 0, 1, 1).data), lum(data.subarray(p, p + 3))];
              worst = Math.min(worst, (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05));
            }
            return worst < (kind === "icon" ? 3 : 4.5) ? [`${name}: ${worst.toFixed(2)}`] : [];
          });
        }, { png, ink });
        expect(faint, `${theme}, scrolled ${top}`).toEqual([]);
      }
      await bare.evaluate((el) => (el as HTMLStyleElement).remove());
    }
  });

  test("a row reached by keyboard is never left under the foot or the header", async ({ page }) => {
    await openColumn(page);
    await page.setViewportSize({ width: 1440, height: 360 });
    const clear = (name: string) => page.evaluate(({ s, name }) => {
      const r = document.querySelector(`${s} [role="treeitem"][aria-label="${name}"]`)!.getBoundingClientRect();
      return r.top >= document.querySelector(`${s} .sidebar-float-top`)!.getBoundingClientRect().bottom - 0.5
        && r.bottom <= document.querySelector(`${s} .sidebar-float-bottom`)!.getBoundingClientRect().top + 0.5;
    }, { s: SIDEBAR, name });
    for (const name of [LAST, TOP_CHATS[0]!, TOP_CHATS[3]!, LOWER_CHATS[0]!]) {
      await chat(page, name).focus();
      await expect.poll(() => clear(name), { message: `${name} is in sight` }).toBe(true);
    }
  });

  test("a chat with nothing to preview has its name in the middle of its row, from the first frame of a reload", async ({ page }) => {
    // A device that has previews of other chats, and a server that never answers: the place is decided here.
    await page.addInitScript(() => localStorage.setItem("topic-previews-cache", JSON.stringify({ other: { text: "Fatto", role: "assistant", at: Date.now() } })));
    await page.route("**/api/topics/previews**", () => {});
    await openColumn(page);
    for (const name of [...TOP_CHATS, LAST]) {
      const off = () => chat(page, name).evaluate((el) => {
        const row = el.getBoundingClientRect();
        const text = el.querySelector('[data-row-name="chat"]')!.getBoundingClientRect();
        return Math.abs(text.top + text.height / 2 - (row.top + row.height / 2));
      });
      await expect.poll(off, { message: `«${name}» off the middle by` }).toBeLessThanOrEqual(1);
    }
  });
});
