/**
 * AN OPEN PROJECT IN THE SIDEBAR IS ONE CARD, measured in the live DOM.
 *
 * Card 0b363072 (owner, 06/12 and 11/12): the project tabs in the sidebar wrap their
 * child cards the way the panels of the project sidebar do (`sectionIsland`,
 * the same component), the accordion arrow sits to the RIGHT of the title, and
 * a board chip on the project's own row, on the name's line (23/12, it was a
 * sub-tab), only on a project with open tasks, open or folded, opens the board
 * filtered on it; Automazioni, Agenti and Board sit on one row of tiles.
 * The open cards a chat opened nest under that chat's row (owner, 15/12: they
 * come back after the redesign had dropped them), closed ones never.
 *
 * @covers STATUSLINE-02
 * The Board tile's counts stay inside the tile at every width measured (the project chips it once fitted are gone with the old row).
 *
 * Two things are demanded of the real layout, at the phone, tablet and desktop
 * widths:
 *   1. every child row of the open project lies INSIDE the project's card;
 *   2. the accordion arrow starts to the right of the project title.
 *
 * `SIDEBAR_ISLAND_SHOTS` names a folder for the pictures, so the same file
 * captures the before and the after.
 */
import { test, expect, type Page } from "@playwright/test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { createTopic, deleteTask, deleteTopic, resetPaneStore, seedProjectInnerChats, seedProjectPane } from "./helpers/api-fixtures";
import { canonicalTmpDir, removeTmpDir } from "./helpers/file-project";
import { projectRow } from "./helpers/project-row";
import { waitForLayoutSettled } from "./helpers/layout";
import { hermetic } from "./fixtures/hermetic";
import { E2E_BASE } from "./helpers/test-server";
import { projectIdForPath as boardIdForPath } from "../../shared/board";

hermetic(test);
const SIDE_TABS = { cookies: [], origins: [{ origin: E2E_BASE, localStorage: [{ name: "app-settings", value: JSON.stringify({ tabsPosition: "side" }) }] }] };
test.use({ storageState: SIDE_TABS });

const SHOTS = process.env.SIDEBAR_ISLAND_SHOTS;
const OPEN = "sito-armonia";
const CLOSED = "crm-clienti";
const OPEN_CHATS = ["Rifinire la landing", "Form contatti", "Prezzi in pagina", "Foto del team"];
const CLOSED_CHATS = ["Import dei contatti", "Report mensile", "Errori di login"];
/** The chat that opened two open cards and a closed one: its nest holds the two. */
const OPENER_CHAT = OPEN_CHATS[0]!;
/** Open, with chats but no task on the board: it must show no board chip. */
const NO_TASKS = "note-interne";
const NO_TASKS_CHATS = ["Verbale riunione", "Idee per il blog", "Lista fornitori"];

const VIEWPORTS = [
  { name: "phone-402", width: 402, height: 874, touch: true, sat: 62, sab: 34 },
  { name: "phone-375", width: 375, height: 812, touch: true, sat: 47, sab: 34 },
  { name: "tablet-768", width: 768, height: 1024, touch: false, sat: 0, sab: 0 },
  { name: "desktop-1440", width: 1440, height: 900, touch: false, sat: 0, sab: 0 },
  { name: "desktop-3440", width: 3440, height: 1440, touch: false, sat: 0, sab: 0 },
];

interface ChipPlace {
  rowHeight: number;
  /** Vertical distance between the chip's centre and the name's. */
  offLine: number;
  /** How far the chip starts before the name and its arrow end. */
  overName: number;
  /** How far the chip goes past the row or under its hover commands. */
  past: number;
  /** Numbers drawn outside the chip's box. */
  clipped: number;
}

/** Where the chip of a project's row sits. Hover the row first to measure its commands. */
async function placeOfChip(page: Page, name: string): Promise<ChipPlace> {
  return page.getByTestId(`project-board-${name}`).evaluate((el) => {
    const row = el.closest<HTMLElement>("[data-tab-state]")!;
    const chip = el.getBoundingClientRect();
    const box = row.getBoundingClientRect();
    const title = row.querySelector('[data-row-name="project"]')!.getBoundingClientRect();
    const chevron = row.querySelector('[data-testid^="project-chevron-"]')!.getBoundingClientRect();
    const rail = row.querySelector<HTMLElement>(".row-actions");
    const railLeft = rail && getComputedStyle(rail).position === "absolute" && rail.offsetWidth > 0 ? rail.getBoundingClientRect().left : box.right;
    return {
      rowHeight: box.height,
      offLine: Math.abs((chip.top + chip.bottom) / 2 - (title.top + title.bottom) / 2),
      overName: Math.max(title.right - chip.left, chevron.right - chip.left),
      past: Math.max(chip.right - box.right, chip.right - railLeft),
      clipped: Array.from(el.querySelectorAll("[data-count]")).filter((n) => {
        const r = n.getBoundingClientRect();
        return r.left < chip.left - 0.5 || r.right > chip.right + 0.5 || n.scrollWidth > n.clientWidth + 1;
      }).length,
    };
  });
}

function expectOnNameLine(place: ChipPlace, touch: boolean) {
  const note = JSON.stringify(place);
  expect(Math.abs(place.rowHeight - (touch ? 44 : 34)), `the row keeps its height: ${note}`).toBeLessThanOrEqual(0.5);
  expect(place.offLine, `the chip is on the name's line: ${note}`).toBeLessThanOrEqual(1.5);
  expect(place.overName, `the chip takes nothing from the name and its arrow: ${note}`).toBeLessThanOrEqual(0.5);
  expect(place.past, `the chip stays in the row, clear of its commands: ${note}`).toBeLessThanOrEqual(0.5);
  expect(place.clipped, `no number is clipped: ${note}`).toBe(0);
}

interface IslandRead {
  island: boolean;
  /** Child rows whose box leaves the project's card, with the overflow. */
  escaped: string[];
  children: number;
  titleRight: number | null;
  chevronLeft: number | null;
  horizontalScroll: boolean;
}

async function readIsland(page: Page, name: string): Promise<IslandRead> {
  return page.evaluate((projectName) => {
    const toggle = document.querySelector<HTMLElement>(`[aria-label="Topics sidebar"] [data-testid="project-toggle-${projectName}"]`);
    const island = toggle?.closest<HTMLElement>("[data-project-island]") ?? null;
    const titleEl = toggle?.querySelector<HTMLElement>('[data-row-name="project"]') ?? null;
    const chevron = document.querySelector<HTMLElement>(`[aria-label="Topics sidebar"] button[aria-label$=" ${projectName}"][aria-expanded]`);
    const out: string[] = [];
    let children = 0;
    if (island) {
      const box = island.getBoundingClientRect();
      for (const row of Array.from(island.querySelectorAll<HTMLElement>('[role="treeitem"], [data-testid="topic-card-row"]'))) {
        const r = row.getBoundingClientRect();
        if (r.width === 0 || r.height === 0) continue;
        children++;
        // Out of the card, or closer than the 6px gap to its side edges.
        const d = Math.max(box.left + 5 - r.left, r.right - (box.right - 5), box.top - r.top, r.bottom - box.bottom);
        if (d > 0.5) out.push(`${(row.textContent ?? "").trim().slice(0, 30)} +${d.toFixed(1)}px`);
      }
    }
    const scroller = document.querySelector<HTMLElement>('[aria-label="Topics sidebar"] .sidebar-column');
    return {
      island: !!island,
      escaped: out,
      children,
      titleRight: titleEl ? titleEl.getBoundingClientRect().right : null,
      chevronLeft: chevron ? chevron.getBoundingClientRect().left : null,
      horizontalScroll: scroller ? scroller.scrollWidth > scroller.clientWidth + 1 : false,
    };
  }, name);
}

test.describe("sidebar: an open project is one card", () => {
  const made: string[] = [];
  const tasks: Array<[string, string]> = [];
  const paths: Record<string, string> = {};
  const ids: Record<string, string[]> = {};

  test.beforeAll(async ({ request }) => {
    // Real-looking names: the shot goes in front of a person. Uniqueness lives in the folder above.
    const root = canonicalTmpDir("e2e-sidebar-island");
    for (const [name, chats] of [[OPEN, OPEN_CHATS], [CLOSED, CLOSED_CHATS], [NO_TASKS, NO_TASKS_CHATS]] as const) {
      const dir = join(root, name);
      mkdirSync(dir, { recursive: true });
      execFileSync("git", ["init", "-q"], { cwd: dir });
      writeFileSync(join(dir, "package.json"), JSON.stringify({ name }));
      paths[name] = dir;
      ids[name] = [];
      for (const c of chats) {
        const id = (await createTopic(request, c, { projectPath: dir, provider: "claude-code" })).id;
        made.push(id);
        ids[name]!.push(id);
      }
    }
    // An always-on agent's session, so the Agenti tile is drawn: an agent is a
    // topic whose folder sits under `.topics/agents/<id>`.
    const agentDir = join(root, ".topics", "agents", "jarvis");
    mkdirSync(agentDir, { recursive: true });
    made.push((await createTopic(request, "Punto del mattino", { projectPath: agentDir, provider: "claude-code" })).id);
    const board = boardIdForPath(paths[OPEN]!);
    // STATUSLINE-02: one card in progress, two queued and one closed. Only the
    // open work is counted on the Board tile: one in-progress count, nothing else.
    // The first chat opened the in-progress card, a queued one and the closed one.
    const opener = ids[OPEN]![0]!;
    for (const [text, status, originTopicId] of [["Sistemare il footer", "in_progress", opener], ["Testi della home", "todo", opener], ["SEO delle pagine", "todo", undefined], ["Logo nuovo", "done", opener]] as const) {
      const res = await request.post(`${E2E_BASE}/api/boards/${board}/tasks`, { data: { text, status, ...(originTopicId ? { originTopicId } : {}) } });
      if (res.ok()) tasks.push([board, ((await res.json()) as { id: string }).id]);
    }
  });

  test.afterAll(async ({ request }) => {
    await resetPaneStore(request, []).catch(() => {});
    for (const [b, t] of tasks) await deleteTask(request, b, t).catch(() => {});
    for (const id of made) await deleteTopic(request, id).catch(() => {});
    for (const p of Object.values(paths)) removeTmpDir(join(p, ".."));
  });

  for (const vp of VIEWPORTS) {
    test(`${vp.name}: children stay inside the card, arrow right of the title`, async ({ browser, request }) => {
      test.info().annotations.push({ type: "spec", description: "LAYOUT-43" });
      const context = await browser.newContext({
        storageState: SIDE_TABS,
        viewport: { width: vp.width, height: vp.height },
        hasTouch: vp.touch,
        isMobile: vp.touch,
      });
      const page = await context.newPage();
      await resetPaneStore(request, []);
      await seedProjectPane(request, paths[OPEN]!);
      await seedProjectPane(request, paths[CLOSED]!);
      await seedProjectInnerChats(request, paths[OPEN]!, ids[OPEN]!);
      await seedProjectInnerChats(request, paths[CLOSED]!, ids[CLOSED]!);
      await seedProjectPane(request, paths[NO_TASKS]!);
      await seedProjectInnerChats(request, paths[NO_TASKS]!, ids[NO_TASKS]!);
      await page.goto(`${E2E_BASE}/?windowChrome=mac`);
      if (vp.touch) {
        await page.evaluate(({ sat, sab }) => {
          document.documentElement.style.setProperty("--sat", `${sat}px`);
          document.documentElement.style.setProperty("--sab", `${sab}px`);
          window.dispatchEvent(new Event("resize"));
        }, vp);
      }
      await expect(projectRow(page, OPEN)).toBeVisible({ timeout: 20_000 });
      await expect(projectRow(page, CLOSED)).toBeVisible();
      // One project open, one closed: the closed one is folded by its own arrow.
      const collapse = page.locator(`[aria-label="Topics sidebar"] button[aria-label="Collapse ${CLOSED}"]`);
      if (await collapse.count()) await collapse.first().click();
      await waitForLayoutSettled(page, '[aria-label="Topics sidebar"]');
      // The nav tiles and the board chip come with live data: wait for them, not for time.
      await expect(page.getByTestId("sidebar-agents")).toBeVisible({ timeout: 20_000 });
      await expect(page.getByTestId(`project-board-${OPEN}`)).toBeVisible({ timeout: 20_000 });
      // The chat that opened cards counts them in a chip of its own row (17/12),
      // closed until opened: one chip in the whole tree, with two open cards,
      // and the cards drawn under that row once it is opened.
      const chip = page.getByTestId("topic-cards-chip");
      await expect(chip).toHaveCount(1, { timeout: 20_000 });
      const opener = page.getByRole("treeitem", { name: new RegExp(OPENER_CHAT) }).first();
      await expect(opener.getByTestId("topic-cards-chip"), "the chip sits in the row of the chat that opened the cards").toHaveCount(1);
      await expect(chip.locator("[data-count]")).toHaveAttribute("data-count", "2");
      await expect(page.getByTestId("topic-card-row")).toHaveCount(0);
      await chip.click();
      const cardRows = page.getByTestId("topic-card-row");
      await expect(cardRows).toHaveText([/Sistemare il footer/, /Testi della home/]);
      expect(await cardRows.evaluateAll((els) => els.map((e) => (e as HTMLElement).dataset.phase)), "open phases only").toEqual(["working", "todo"]);
      const rowBottom = (await opener.boundingBox())!;
      expect((await cardRows.first().boundingBox())!.y, "the cards are drawn below that chat's row").toBeGreaterThanOrEqual(rowBottom.y + rowBottom.height - 0.5);
      await expect(page.getByText("Logo nuovo")).toHaveCount(0);
      await waitForLayoutSettled(page, '[aria-label="Topics sidebar"]');

      // Kept in the results too: the pull request's screens job collects them.
      await page.screenshot({ path: test.info().outputPath(`${vp.name}.png`) });
      if (SHOTS) {
        mkdirSync(SHOTS, { recursive: true });
        await page.screenshot({ path: join(SHOTS, `${vp.name}.png`) });
      }

      const m = await readIsland(page, OPEN);
      test.info().annotations.push({ type: "misure", description: JSON.stringify(m) });
      expect(m.island, "the open project is wrapped in its card").toBe(true);
      expect(m.children, "the card holds the project's child rows").toBeGreaterThanOrEqual(OPEN_CHATS.length);
      expect(m.escaped, "no child row leaves the project's card").toEqual([]);
      expect(m.titleRight, "project title measured").not.toBeNull();
      expect(m.chevronLeft, "accordion arrow measured").not.toBeNull();
      expect(m.chevronLeft!, "the accordion arrow sits to the right of the title").toBeGreaterThanOrEqual(m.titleRight! - 0.5);
      expect(m.horizontalScroll, "no horizontal scroll in the sidebar").toBe(false);
      if (vp.touch) {
        // Under a finger every accordion in the tree is a 44x44 target (the glyph stays 14).
        const small = await page.evaluate(() =>
          Array.from(document.querySelectorAll<HTMLElement>('[aria-label="Topics sidebar"] [data-testid^="project-chevron-"]'))
            .map((el) => ({ el, r: el.getBoundingClientRect() }))
            .filter(({ r }) => r.width > 0 && (r.width < 43.5 || r.height < 43.5))
            .map(({ el, r }) => `${el.getAttribute("aria-label") ?? el.textContent?.trim()} ${r.width.toFixed(0)}x${r.height.toFixed(0)}`),
        );
        expect(small, "touch targets under 44x44").toEqual([]);
      }
      // The project's board chip: on the project with tasks, never on the one
      // without, on the name's line, and out from under the hover commands.
      const boardChip = page.getByTestId(`project-board-${OPEN}`);
      await expect(boardChip.getByTestId("board-count-in_progress")).toHaveAttribute("data-count", "1");
      if (!vp.touch) await projectRow(page, OPEN).hover();
      const place = await placeOfChip(page, OPEN);
      test.info().annotations.push({ type: "board-chip", description: JSON.stringify(place) });
      expectOnNameLine(place, vp.touch);
      await expect(projectRow(page, NO_TASKS)).toBeVisible();
      expect(await page.getByTestId(`project-board-${NO_TASKS}`).count(), "board chip on a project with no tasks").toBe(0);

      // Automazioni, Agenti and Board: one row, same y, every tile at least 44x44.
      const nav = await page.evaluate(() =>
        Array.from(document.querySelectorAll<HTMLElement>('[data-testid="sidebar-nav-row"] > [role="treeitem"]')).map((el) => {
          const r = el.getBoundingClientRect();
          const row = el.parentElement!.getBoundingClientRect();
          const label = el.querySelector<HTMLElement>("[data-row-name]");
          return {
            id: el.dataset.testid ?? "",
            top: Math.round(r.top),
            w: r.width,
            h: r.height,
            out: Math.max(row.left - r.left, r.right - row.right),
            cut: label && getComputedStyle(label).display !== "none" ? label.scrollWidth - label.clientWidth : 0,
          };
        }),
      );
      test.info().annotations.push({ type: "nav", description: JSON.stringify(nav) });
      expect(nav.map((n) => n.id).sort(), "all three nav tiles drawn").toEqual(["sidebar-agents", "sidebar-automations", "sidebar-board-generale"]);
      expect(new Set(nav.map((n) => n.top)).size, `nav tiles on one line: ${JSON.stringify(nav)}`).toBe(1);
      for (const n of nav) expect(Math.min(n.w, n.h), `${n.id} is ${n.w.toFixed(0)}x${n.h.toFixed(0)}`).toBeGreaterThanOrEqual(43.5);
      for (const n of nav) {
        expect(n.out, `${n.id} sticks out of the nav row`).toBeLessThanOrEqual(0.5);
        expect(n.cut, `${n.id} label is cut`).toBeLessThanOrEqual(0);
      }
      // LAYOUT-43 (card 76c69af7): the open project's header sits in its card the way
      // a section header of the project sidebar sits in its island (SECTION_CARD in
      // sectionIsland): no margin, flush on the left, right and top edge, same left
      // padding and height. The project sidebar's Files header is the reference
      // wherever it is drawn (desktop); the flush edges are demanded everywhere.
      const flush = await page.evaluate((projectName) => {
        const read = (header: HTMLElement | null | undefined, island: HTMLElement | null | undefined) => {
          if (!header || !island) return null;
          const h = header.getBoundingClientRect();
          const i = island.getBoundingClientRect();
          if (h.width === 0) return null;
          const cs = getComputedStyle(header);
          return {
            margin: [cs.marginTop, cs.marginRight, cs.marginBottom, cs.marginLeft].map((v) => parseFloat(v)),
            left: h.left - i.left,
            right: i.right - h.right,
            top: h.top - i.top,
            padding: parseFloat(cs.paddingLeft),
            height: h.height,
          };
        };
        const toggle = document.querySelector<HTMLElement>(`[aria-label="Topics sidebar"] [data-testid="project-toggle-${projectName}"]`);
        const files = document.querySelector<HTMLElement>('[data-testid="project-sidebar-files"]');
        return {
          parent: read(toggle?.closest<HTMLElement>("[data-tab-state]"), toggle?.closest<HTMLElement>("[data-project-island]")),
          section: read(files, files?.closest<HTMLElement>("[data-section-island]")),
        };
      }, OPEN);
      test.info().annotations.push({ type: "flush", description: JSON.stringify(flush) });
      // The three tiles: glyph and name of each at one height, equal widths, and the
      // Board counts beside the glyph do not push it off the tile's centre.
      const tiles = await page.evaluate(() =>
        Array.from(document.querySelectorAll<HTMLElement>('[data-testid="sidebar-nav-row"] > [role="treeitem"]')).map((el) => {
          const t = el.getBoundingClientRect();
          const g = el.querySelector("svg")!.getBoundingClientRect();
          const label = el.querySelector<HTMLElement>("[data-row-name]");
          const shown = !!label && getComputedStyle(label).display !== "none";
          return {
            id: el.dataset.testid ?? "",
            w: t.width,
            h: t.height,
            glyphTop: g.top - t.top,
            glyphOffCentre: g.left + g.width / 2 - (t.left + t.width / 2),
            labelTop: shown ? label!.getBoundingClientRect().top - t.top : null,
            labelBottom: shown ? t.bottom - label!.getBoundingClientRect().bottom : null,
          };
        }),
      );
      test.info().annotations.push({ type: "tiles", description: JSON.stringify(tiles) });
      const parent = flush.parent;
      expect(parent, "open project header measured").not.toBeNull();
      expect(Math.max(...parent!.margin.map(Math.abs)), `parent header has no margin: ${JSON.stringify(flush)}`).toBeLessThanOrEqual(0.5);
      expect(Math.max(Math.abs(parent!.left), Math.abs(parent!.right), Math.abs(parent!.top)), `parent header flush with its card: ${JSON.stringify(flush)}`).toBeLessThanOrEqual(1);
      if (!vp.touch) expect(flush.section, "project sidebar Files header drawn on desktop").not.toBeNull();
      if (flush.section) {
        for (const k of ["left", "top", "padding", "height"] as const) {
          expect(Math.abs(parent![k] - flush.section[k]), `${k}: parent ${parent![k]} vs project sidebar ${flush.section[k]}`).toBeLessThanOrEqual(1);
        }
      }
      const spread = (xs: number[]) => Math.max(...xs) - Math.min(...xs);
      expect(spread(tiles.map((t) => t.glyphTop)), `glyphs at one height: ${JSON.stringify(tiles)}`).toBeLessThanOrEqual(1);
      expect(spread(tiles.map((t) => t.w)), `tiles of one width: ${JSON.stringify(tiles)}`).toBeLessThanOrEqual(1);
      for (const t of tiles) expect(Math.abs(t.glyphOffCentre), `${t.id} glyph centred: ${JSON.stringify(t)}`).toBeLessThanOrEqual(1);
      const labelTops = tiles.map((t) => t.labelTop).filter((v): v is number => v !== null);
      if (labelTops.length) expect(spread(labelTops), `names at one height: ${JSON.stringify(tiles)}`).toBeLessThanOrEqual(1);
      // A 44px tile with no line under the name holds glyph and name in its middle.
      for (const t of tiles.filter((x) => x.h <= 44.5 && x.labelBottom !== null)) {
        expect(Math.abs(t.glyphTop - t.labelBottom!), `${t.id} glyph and name centred: ${JSON.stringify(t)}`).toBeLessThanOrEqual(1);
      }
      // STATUSLINE-02: the tile counts open work only, icon and number together,
      // and every count lies inside the tile.
      const tile = page.getByTestId("sidebar-board-generale");
      await expect(tile.getByTestId("board-count-in_progress")).toHaveText("1");
      await expect(tile.locator('[data-testid="board-count-todo"], [data-testid="board-count-done"], [data-testid="board-count-backlog"]')).toHaveCount(0);
      const counts = await tile.evaluate((el) => {
        const t = el.getBoundingClientRect();
        return Array.from(el.querySelectorAll<HTMLElement>('[data-testid^="board-count-"]')).map((c) => {
          const r = c.getBoundingClientRect();
          return { id: c.dataset.testid, icon: !!c.querySelector("svg, canvas"), n: c.textContent?.trim() ?? "", out: Math.max(t.left - r.left, r.right - t.right, t.top - r.top, r.bottom - t.bottom) };
        });
      });
      expect(counts.length, `at most two counts: ${JSON.stringify(counts)}`).toBeLessThanOrEqual(2);
      for (const c of counts) {
        expect(c.icon && /^\d+$/.test(c.n), `${c.id} shows icon and number: ${JSON.stringify(c)}`).toBe(true);
        expect(c.out, `${c.id} sticks out of the Board tile`).toBeLessThanOrEqual(0.5);
      }

      // The old Kanban row stays gone; the cards are counted only in the row of the chat that opened them.
      await expect(page.getByText(/Kanban del progetto|Project Kanban/)).toHaveCount(0);
      await expect(page.getByTestId("topic-cards-chip")).toHaveCount(1);
      await expect(page.getByTestId("topic-cards-nest")).toHaveCount(0);

      const closed = await readIsland(page, CLOSED);
      expect(closed.island, "a closed project is a plain row, not a card").toBe(false);

      // Folded, the project keeps its chip.
      if (!vp.touch) {
        const fold = page.locator(`[aria-label="Topics sidebar"] button[aria-label="Collapse ${OPEN}"]`);
        await fold.click();
        await expect(boardChip).toBeVisible();
        await waitForLayoutSettled(page, '[aria-label="Topics sidebar"]');
        await projectRow(page, OPEN).hover();
        expectOnNameLine(await placeOfChip(page, OPEN), false);
        await page.locator(`[aria-label="Topics sidebar"] button[aria-label="Expand ${OPEN}"]`).click();
      }

      // The chip opens the board filtered on the project, without folding it:
      // the kanban inside THIS project's window, not the general one.
      const projectBoard = page.locator(`[data-testid="project-window"][data-project-path="${paths[OPEN]}"]`).getByTestId("kanban-board");
      await expect(projectBoard).toHaveCount(0);
      await boardChip.click();
      await expect(projectBoard).toBeVisible({ timeout: 15_000 });
      if (!vp.touch) await expect(boardChip, "the project stays open").toBeVisible();
      await context.close();
    });
  }
  // Card point 5: with tabs on top, the first tab sits as far from the bar's left
  // edge as from its top edge (same inset on both sides of the corner).
  for (const vp of VIEWPORTS.filter((v) => !v.touch)) {
    test(`${vp.name}: top tab bar, left inset equals top inset`, async ({ browser, request }) => {
      test.info().annotations.push({ type: "spec", description: "LAYOUT-43" });
      const context = await browser.newContext({ viewport: { width: vp.width, height: vp.height } });
      const page = await context.newPage();
      await resetPaneStore(request, []);
      await seedProjectPane(request, paths[OPEN]!);
      await seedProjectInnerChats(request, paths[OPEN]!, ids[OPEN]!);
      await page.goto(`${E2E_BASE}/?windowChrome=mac`);
      const tab = page.locator('.pane-chrome-bar [role="tab"]').first();
      await expect(tab).toBeVisible({ timeout: 20_000 });
      await waitForLayoutSettled(page, ".pane-chrome-bar");
      const g = await tab.evaluate((el) => {
        const bar = el.closest<HTMLElement>(".pane-chrome-bar")!.getBoundingClientRect();
        const r = el.getBoundingClientRect();
        const chain: string[] = [];
        for (let n: HTMLElement | null = el as HTMLElement; n && !n.classList.contains("pane-chrome-bar"); n = n.parentElement) {
          const cs = getComputedStyle(n);
          chain.push(`${n.tagName}.${String(n.className).slice(0, 60)} L${(n.getBoundingClientRect().left - bar.left).toFixed(0)} pl${cs.paddingLeft} ml${cs.marginLeft}`);
        }
        return { left: r.left - bar.left, top: r.top - bar.top, chain };
      });
      test.info().annotations.push({ type: "inset", description: JSON.stringify(g) });
      expect(Math.abs(g.left - g.top), `left ${g.left.toFixed(1)} vs top ${g.top.toFixed(1)}\n${g.chain.join("\n")}`).toBeLessThanOrEqual(1);
      await context.close();
    });
  }

  // The widest the chip gets: three numbers of two digits. In the column's 256
  // they do not fit beside the name: the most urgent one stays and a dropdown
  // says them all. On a phone the column is wide and all three are on the row.
  // Last on purpose: it adds cards to the board the tests above count.
  test("three two-digit counts: the most urgent beside the name, the rest in a dropdown", async ({ page, request }) => {
    test.info().annotations.push({ type: "spec", description: "LAYOUT-43" });
    const board = boardIdForPath(paths[OPEN]!);
    for (const status of ["review", "in_progress", "todo"]) {
      for (let i = 1; i <= 12; i++) {
        const res = await request.post(`${E2E_BASE}/api/boards/${board}/tasks`, { data: { text: `${status} ${i}`, status } });
        expect(res.ok(), `card ${status} ${i} created`).toBe(true);
        const id = ((await res.json()) as { id: string }).id;
        tasks.push([board, id]);
        // A queued card counts as pending only while it waits on something.
        if (status === "todo") {
          const bound = await request.post(`${E2E_BASE}/api/test/tasks/${id}/bind-topic`, { data: { topicId: ids[OPEN]![0]!, dispatchState: "waiting" } });
          expect(bound.ok(), `card ${status} ${i} set waiting`).toBe(true);
        }
      }
    }
    await resetPaneStore(request, []);
    await seedProjectPane(request, paths[OPEN]!);
    await seedProjectInnerChats(request, paths[OPEN]!, ids[OPEN]!);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${E2E_BASE}/?windowChrome=mac`);
    const boardChip = page.getByTestId(`project-board-${OPEN}`);
    await expect(boardChip.getByTestId("board-count-review")).toHaveAttribute("data-count", /^\d{2}$/, { timeout: 20_000 });
    await expect(boardChip.locator("[data-count]"), "only the most urgent beside the name").toHaveCount(1);
    await waitForLayoutSettled(page, '[aria-label="Topics sidebar"]');
    await projectRow(page, OPEN).hover();
    expectOnNameLine(await placeOfChip(page, OPEN), false);
    const nameCut = await projectRow(page, OPEN).locator('[data-row-name="project"]').evaluate((n) => n.scrollWidth - n.clientWidth);
    expect(nameCut, "the name is read in full").toBeLessThanOrEqual(0);
    await page.screenshot({ path: test.info().outputPath("three-counts-1440.png") });

    const projectBoard = page.locator(`[data-testid="project-window"][data-project-path="${paths[OPEN]}"]`).getByTestId("kanban-board");
    await boardChip.click();
    const menu = page.getByTestId("project-board-menu");
    for (const kind of ["needsYou", "working", "pending"]) {
      await expect(menu.getByTestId(`project-board-menu-${kind}`)).toHaveText(/\d{2}/);
    }
    await expect(projectBoard, "the chip that hides numbers opens the dropdown, not the board").toHaveCount(0);
    await page.screenshot({ path: test.info().outputPath("three-counts-menu-1440.png") });
    await page.getByTestId("project-board-menu-open").click();
    await expect(menu).toHaveCount(0);
    await expect(projectBoard).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId(`project-chevron-${OPEN}`), "the project stays open").toHaveAttribute("aria-expanded", "true");

    // A column dragged wide has room for all three: they are on the row, and
    // the chip opens the board at once.
    const openPage = async (width: number, touch: boolean, sidebarWidth?: number) => {
      const state = sidebarWidth
        ? { cookies: [], origins: [{ origin: E2E_BASE, localStorage: [{ name: "app-settings", value: JSON.stringify({ tabsPosition: "side", sidebarWidth }) }] }] }
        : SIDE_TABS;
      const context = await page.context().browser()!.newContext({ storageState: state, viewport: { width, height: 850 }, hasTouch: touch, isMobile: touch });
      const other = await context.newPage();
      await resetPaneStore(request, []);
      await seedProjectPane(request, paths[OPEN]!);
      await seedProjectInnerChats(request, paths[OPEN]!, ids[OPEN]!);
      await other.goto(`${E2E_BASE}/?windowChrome=mac`);
      const chip = other.getByTestId(`project-board-${OPEN}`);
      await expect(chip).toBeVisible({ timeout: 20_000 });
      return { context, other, chip };
    };

    const wide = await openPage(1440, false, 420);
    await expect(wide.chip.locator("[data-count]")).toHaveCount(3, { timeout: 20_000 });
    await projectRow(wide.other, OPEN).hover();
    expectOnNameLine(await placeOfChip(wide.other, OPEN), false);
    await wide.other.screenshot({ path: test.info().outputPath("three-counts-wide-1440.png") });
    await wide.chip.click();
    await expect(wide.other.locator(`[data-testid="project-window"][data-project-path="${paths[OPEN]}"]`).getByTestId("kanban-board")).toBeVisible({ timeout: 15_000 });
    await expect(wide.other.getByTestId("project-board-menu")).toHaveCount(0);
    await wide.context.close();

    // A phone's rail stays in the flow, so three numbers do not fit at 375.
    const phone = await openPage(375, true);
    await expect(phone.chip.locator("[data-count]")).toHaveCount(1, { timeout: 20_000 });
    await waitForLayoutSettled(phone.other, '[aria-label="Topics sidebar"]');
    expectOnNameLine(await placeOfChip(phone.other, OPEN), true);
    await phone.other.screenshot({ path: test.info().outputPath("three-counts-375.png") });
    await phone.chip.tap();
    const sheet = phone.other.getByTestId("project-board-menu");
    for (const kind of ["needsYou", "working", "pending"]) await expect(sheet.getByTestId(`project-board-menu-${kind}`)).toBeVisible();
    await phone.other.screenshot({ path: test.info().outputPath("three-counts-menu-375.png") });
    await phone.other.getByTestId("project-board-menu-open").tap();
    await expect(sheet).toHaveCount(0);
    await expect(phone.other.getByTestId("kanban-board").first()).toBeVisible({ timeout: 15_000 });
    await phone.context.close();
  });
});
