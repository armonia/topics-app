/**
 * AN OPEN PROJECT IN THE SIDEBAR IS ONE CARD, measured in the live DOM.
 *
 * Card 0b363072 (owner, 06/12 and 11/12): the project tabs in the sidebar wrap their
 * child cards the way the panels of the project sidebar do (`sectionIsland`,
 * the same component), the accordion arrow sits to the RIGHT of the title, and
 * a «Board» sub-tab, only on a project with open tasks, opens the board
 * filtered on it; Automazioni, Agenti and Board sit on one row of tiles.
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
/** Open, with chats but no task on the board: it must show no Board sub-tab. */
const NO_TASKS = "note-interne";
const NO_TASKS_CHATS = ["Verbale riunione", "Idee per il blog", "Lista fornitori"];

const VIEWPORTS = [
  { name: "phone-402", width: 402, height: 874, touch: true, sat: 62, sab: 34 },
  { name: "phone-375", width: 375, height: 812, touch: true, sat: 47, sab: 34 },
  { name: "tablet-768", width: 768, height: 1024, touch: false, sat: 0, sab: 0 },
  { name: "desktop-1440", width: 1440, height: 900, touch: false, sat: 0, sab: 0 },
];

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
      for (const row of Array.from(island.querySelectorAll<HTMLElement>('[role="treeitem"], [data-testid^="project-board-"]'))) {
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
    for (const [text, status] of [["Sistemare il footer", "in_progress"], ["Testi della home", "todo"], ["SEO delle pagine", "todo"], ["Logo nuovo", "done"]] as const) {
      const res = await request.post(`${E2E_BASE}/api/boards/${board}/tasks`, { data: { text, status } });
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
      // The nav tiles and the Board sub-tab come with live data: wait for them, not for time.
      await expect(page.getByTestId("sidebar-agents")).toBeVisible({ timeout: 20_000 });
      await expect(page.getByTestId(`project-board-${OPEN}`)).toBeVisible({ timeout: 20_000 });
      await waitForLayoutSettled(page, '[aria-label="Topics sidebar"]');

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
      // The project's Board sub-tab: on the project with tasks, never on the one without.
      await expect(page.getByTestId(`project-board-${OPEN}`)).toBeVisible();
      await expect(projectRow(page, NO_TASKS)).toBeVisible();
      expect(await page.getByTestId(`project-board-${NO_TASKS}`).count(), "Board sub-tab on a project with no tasks").toBe(0);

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
      // The parent header is flush with its card (no margin, same left, right and top
      // edge), and the glyph and the name of the three tiles sit at the same height.
      // `nav` above ran at this width, so both sides of the 210px container step are
      // covered by the viewports.
      const flush = await page.evaluate((projectName) => {
        const toggle = document.querySelector<HTMLElement>(`[aria-label="Topics sidebar"] [data-testid="project-toggle-${projectName}"]`);
        const header = toggle?.closest<HTMLElement>("[data-tab-state]");
        const island = toggle?.closest<HTMLElement>("[data-project-island]");
        if (!header || !island) return null;
        const h = header.getBoundingClientRect();
        const i = island.getBoundingClientRect();
        const cs = getComputedStyle(header);
        return { margin: [cs.marginTop, cs.marginRight, cs.marginBottom, cs.marginLeft], left: h.left - i.left, right: i.right - h.right, top: h.top - i.top };
      }, OPEN);
      expect(flush, "open project header measured").not.toBeNull();
      expect(flush!.margin, "parent header has no margin").toEqual(["0px", "0px", "0px", "0px"]);
      expect(Math.max(Math.abs(flush!.left), Math.abs(flush!.right), Math.abs(flush!.top)), `header flush with its card: ${JSON.stringify(flush)}`).toBeLessThanOrEqual(1);
      const quota = await page.evaluate(() =>
        Array.from(document.querySelectorAll<HTMLElement>('[data-testid="sidebar-nav-row"] > [role="treeitem"]')).map((el) => {
          const glyph = el.querySelector("svg")?.getBoundingClientRect();
          const label = el.querySelector<HTMLElement>("[data-row-name]");
          const shown = label && getComputedStyle(label).display !== "none";
          return { glyphTop: glyph ? Math.round(glyph.top * 2) / 2 : null, labelTop: shown ? Math.round(label.getBoundingClientRect().top * 2) / 2 : null };
        }),
      );
      test.info().annotations.push({ type: "quota", description: JSON.stringify(quota) });
      expect(new Set(quota.map((q) => q.glyphTop)).size, `glyphs at one height: ${JSON.stringify(quota)}`).toBe(1);
      expect(new Set(quota.map((q) => q.labelTop)).size, `names at one height: ${JSON.stringify(quota)}`).toBe(1);
      // STATUSLINE-02: the tile counts open work only, icon and number together,
      // and every count lies inside the tile.
      const tile = page.getByTestId("sidebar-board-generale");
      await expect(tile.getByTestId("board-count-in_progress")).toHaveText("1");
      await expect(tile.locator('[data-testid="board-count-todo"], [data-testid="board-count-done"], [data-testid="board-count-backlog"]')).toHaveCount(0);
      const counts = await tile.evaluate((el) => {
        const t = el.getBoundingClientRect();
        return Array.from(el.querySelectorAll<HTMLElement>('[data-testid^="board-count-"]')).map((c) => {
          const r = c.getBoundingClientRect();
          return { id: c.dataset.testid, icon: !!c.querySelector("svg"), n: c.textContent?.trim() ?? "", out: Math.max(t.left - r.left, r.right - t.right, t.top - r.top, r.bottom - t.bottom) };
        });
      });
      expect(counts.length, `at most two counts: ${JSON.stringify(counts)}`).toBeLessThanOrEqual(2);
      for (const c of counts) {
        expect(c.icon && /^\d+$/.test(c.n), `${c.id} shows icon and number: ${JSON.stringify(c)}`).toBe(true);
        expect(c.out, `${c.id} sticks out of the Board tile`).toBeLessThanOrEqual(0.5);
      }

      // The old Kanban row and the cards under each chat are gone everywhere.
      await expect(page.getByText(/Kanban del progetto|Project Kanban/)).toHaveCount(0);
      await expect(page.getByTestId("topic-cards-nest")).toHaveCount(0);

      const closed = await readIsland(page, CLOSED);
      expect(closed.island, "a closed project is a plain row, not a card").toBe(false);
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
});
