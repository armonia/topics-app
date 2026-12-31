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
 * @covers STATUSLINE-02, LAYOUT-43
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
import { projectStep } from "./helpers/motion-contract";
import { createTopic, deleteTask, deleteTopic, putAgentOnCard, resetPaneStore, seedProjectInnerChats, seedProjectPane } from "./helpers/api-fixtures";
import { canonicalTmpDir, removeTmpDir } from "./helpers/file-project";
import { projectRow } from "./helpers/project-row";
import { expectOnNameLine, placeOfChip } from "./helpers/board-chip";
import { waitForLayoutSettled } from "./helpers/layout";
import { AA_TESTO, paintedContrast } from "./helpers/contrast";
import { hermetic } from "./fixtures/hermetic";
import { E2E_BASE } from "./helpers/test-server";
import { startFakeHub, type FakeHub } from "./helpers/fake-hub";
import { COLUMN_GAP } from "../../client/src/lib/selectionStyles";
import { boardIdFor, ensureBoardProject } from "./helpers/board-project";

hermetic(test);
const SIDE_TABS = { cookies: [], origins: [{ origin: E2E_BASE, localStorage: [{ name: "app-settings", value: JSON.stringify({ tabsPosition: "side" }) }] }] };
test.use({ storageState: SIDE_TABS });

const SHOTS = process.env.SIDEBAR_ISLAND_SHOTS ?? (process.env.CI ? "test-results/sidebar-island" : undefined);
const OPEN = "sito-armonia";
const CLOSED = "crm-clienti";
const OPEN_CHATS = ["Rifinire la landing", "Form contatti", "Prezzi in pagina", "Foto del team"];
const CLOSED_CHATS = ["Import dei contatti", "Report mensile", "Errori di login"];
/** The chat that opened two open cards and a closed one: its nest holds the two. */
const OPENER_CHAT = OPEN_CHATS[0]!;
/** Open, with chats but no task on the board: it must show no board chip. */
const NO_TASKS = "note-interne";
const NO_TASKS_CHATS = ["Verbale riunione", "Idee per il blog", "Lista fornitori"];
/** Cards in review on the open project's board: the Board tile's badge. */
const REVIEW_CARDS = 12;

const VIEWPORTS = [
  { name: "phone-320", width: 320, height: 700, touch: true, sat: 20, sab: 0 },
  { name: "phone-402", width: 402, height: 874, touch: true, sat: 62, sab: 34 },
  { name: "phone-390", width: 390, height: 844, touch: true, sat: 47, sab: 34 },
  { name: "phone-375", width: 375, height: 812, touch: true, sat: 47, sab: 34 },
  { name: "tablet-768", width: 768, height: 1024, touch: false, sat: 0, sab: 0 },
  { name: "desktop-1440", width: 1440, height: 900, touch: false, sat: 0, sab: 0 },
  { name: "desktop-3440", width: 3440, height: 1440, touch: false, sat: 0, sab: 0 },
];

interface IslandRead {
  island: boolean;
  /** Child rows whose box leaves the project's card, with the overflow. */
  escaped: string[];
  children: number;
  titleLeft: number | null;
  chevronRight: number | null;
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
        // Out of the card: its rows run edge to edge, like its header.
        const d = Math.max(box.left - r.left, r.right - box.right, box.top - r.top, r.bottom - box.bottom);
        if (d > 0.5) out.push(`${(row.textContent ?? "").trim().slice(0, 30)} +${d.toFixed(1)}px`);
      }
    }
    const scroller = document.querySelector<HTMLElement>('[aria-label="Topics sidebar"] .sidebar-column');
    return {
      island: !!island,
      escaped: out,
      children,
      titleLeft: titleEl ? titleEl.getBoundingClientRect().left : null,
      chevronRight: chevron ? chevron.querySelector("svg")!.getBoundingClientRect().right : null,
      horizontalScroll: scroller ? scroller.scrollWidth > scroller.clientWidth + 1 : false,
    };
  }, name);
}

test.describe("sidebar: an open project is one card", () => {
  const made: string[] = [];
  const tasks: Array<[string, string]> = [];
  const paths: Record<string, string> = {};
  const ids: Record<string, string[]> = {};
  let hub: FakeHub | null = null;
  let atWork = "";

  test.beforeAll(async ({ request }) => {
    // The hub with automations to fix, so the Automazioni tile wears its badge.
    hub = await startFakeHub(undefined, { automations: true });
    await expect.poll(async () => {
      const snap = (await (await request.get(`${E2E_BASE}/api/hub-live`)).json()) as Record<string, { data?: unknown }>;
      return snap.automations?.data !== undefined;
    }, { timeout: 30_000 }).toBe(true);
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
    // Two chats with a last message (two lines) among the ones with none (one line).
    for (const [i, content] of [[1, "Ho aggiunto la validazione dell'email"], [2, "Tre piani, il secondo in evidenza"]] as const) {
      await request.post(`${E2E_BASE}/api/topics/${ids[OPEN]![i]}/system-message`, { data: { content } });
    }
    // An always-on agent's session, so the Agenti tile is drawn: an agent is a
    // topic whose folder sits under `.topics/agents/<id>`.
    const agentDir = join(root, ".topics", "agents", "jarvis");
    mkdirSync(agentDir, { recursive: true });
    made.push((await createTopic(request, "Punto del mattino", { projectPath: agentDir, provider: "claude-code" })).id);
    const board = boardIdFor(paths[OPEN]!);
    // STATUSLINE-02: one card in progress, two queued and one closed. Only the
    // open work is counted on the Board tile: one in-progress count, nothing else.
    // The first chat opened the in-progress card, a queued one and the closed one.
    const opener = ids[OPEN]![0]!;
    for (const [text, status, originTopicId] of [["Sistemare il footer", "in_progress", opener], ["Testi della home", "todo", opener], ["SEO delle pagine", "todo", undefined], ["Logo nuovo", "done", opener]] as const) {
      await ensureBoardProject(request, board);
      const res = await request.post(`${E2E_BASE}/api/boards/${board}/tasks`, { data: { text, status: status === "done" ? "todo" : status, ...(originTopicId ? { originTopicId } : {}) } });
      expect(res.ok(), await res.text()).toBe(true);
      const { id } = (await res.json()) as { id: string };
      tasks.push([board, id]);
      if (status === "in_progress") atWork = id;
      // No card is born closed: it is closed after.
      if (status === "done") expect((await request.patch(`${E2E_BASE}/api/boards/${board}/tasks/${id}`, { data: { status } })).ok()).toBe(true);
    }
    // Twelve cards awaiting you, opened by no chat: the Board tile's badge has two
    // figures, as in the owner's shot of 18/12 («26» over the glyph).
    for (let i = 1; i <= REVIEW_CARDS; i++) {
      await ensureBoardProject(request, board);
      const res = await request.post(`${E2E_BASE}/api/boards/${board}/tasks`, { data: { text: `Rivedere la pagina ${i}`, status: "review" } });
      if (res.ok()) tasks.push([board, ((await res.json()) as { id: string }).id]);
    }
  });

  // Before each: the hold on the reconcile is shorter than the file.
  test.beforeEach(({ request }) => putAgentOnCard(request, atWork));

  test.afterAll(async ({ request }) => {
    await hub?.close();
    await resetPaneStore(request, []).catch(() => {});
    for (const [b, t] of tasks) await deleteTask(request, b, t).catch(() => {});
    for (const id of made) await deleteTopic(request, id).catch(() => {});
    for (const p of Object.values(paths)) removeTmpDir(join(p, ".."));
  });

  for (const vp of VIEWPORTS) {
    test(`${vp.name}: children stay inside the card, arrow before the title`, async ({ browser, request }) => {
      test.info().annotations.push({ type: "spec", description: "LAYOUT-43" });
      const context = await browser.newContext({
        storageState: SIDE_TABS,
        viewport: { width: vp.width, height: vp.height },
        hasTouch: vp.touch,
        isMobile: vp.touch,
      });
      const page = await context.newPage();
      // The Agents page open, so its tile is drawn as an open tab: seeded on a phone,
      // where a tap would cover the list; clicked on a desktop once the project
      // sidebar (the reference for the header) has been measured.
      await resetPaneStore(request, vp.touch ? ["__agents__"] : []);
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
      const collapse = page.locator(`[aria-label="Topics sidebar"] button[aria-label="Comprimi ${CLOSED}"]`);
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
      // With a mouse the row's circle is over its last chip: the arrow opens the same rows.
      if (vp.touch) await chip.click(); else await opener.getByTestId("subagents-accordion").click();
      const cardRows = page.getByTestId("topic-card-row");
      await expect(cardRows).toHaveText([/Sistemare il footer/, /Testi della home/]);
      expect(await cardRows.evaluateAll((els) => els.map((e) => (e as HTMLElement).dataset.phase)), "open phases only").toEqual(["working", "todo"]);
      const rowBottom = (await opener.boundingBox())!;
      expect((await cardRows.first().boundingBox())!.y, "the cards are drawn below that chat's row").toBeGreaterThanOrEqual(rowBottom.y + rowBottom.height - 0.5);
      // In the column: the chat that opened it has its outcome among the messages.
      await expect(page.locator('[aria-label="Topics sidebar"]').getByText("Logo nuovo")).toHaveCount(0);
      await waitForLayoutSettled(page, '[aria-label="Topics sidebar"]');

      // Kept in the results too: the pull request's screens job collects them.
      await page.screenshot({ path: test.info().outputPath(`${vp.name}.png`) });
      if (SHOTS) {
        mkdirSync(SHOTS, { recursive: true });
        await page.screenshot({ path: join(SHOTS, `${vp.name}.png`) });
      }

      // Both badges drawn before the picture and the measures.
      await expect(page.getByTestId("sidebar-agents-waiting")).toHaveAttribute("data-notification-count", "5", { timeout: 20_000 });
      await expect(page.getByTestId("sidebar-board-generale").getByTestId("board-count-review")).toHaveAttribute("data-notification-count", String(REVIEW_CARDS), { timeout: 20_000 });
      await waitForLayoutSettled(page, '[aria-label="Topics sidebar"]');
      const m = await readIsland(page, OPEN);
      // Read before the Agents page comes to the front (desktop), which unfolds the list.
      const closed = await readIsland(page, CLOSED);
      test.info().annotations.push({ type: "misure", description: JSON.stringify(m) });
      expect(m.island, "the open project is wrapped in its card").toBe(true);
      // Card 61f9d054: the corner of a project is the same closed and open.
      const cornerOf = (name: string) =>
        projectRow(page, name).evaluate((el) => {
          const surface = el.closest<HTMLElement>("[data-project-island]") ?? el.closest<HTMLElement>(".row-card")!;
          return getComputedStyle(surface).borderTopLeftRadius;
        });
      expect(await cornerOf(OPEN), "opening a project does not change its corner").toBe(await cornerOf(CLOSED));
      expect(await cornerOf(OPEN)).toBe("8px");
      expect(m.children, "the card holds the project's child rows").toBeGreaterThanOrEqual(OPEN_CHATS.length);
      expect(m.escaped, "no child row leaves the project's card").toEqual([]);
      expect(m.titleLeft, "project title measured").not.toBeNull();
      expect(m.chevronRight, "accordion arrow measured").not.toBeNull();
      expect(m.chevronRight!, "the accordion arrow leads the title").toBeLessThanOrEqual(m.titleLeft! + 0.5);
      expect(m.horizontalScroll, "no horizontal scroll in the sidebar").toBe(false);
      // A chat row with no preview line: the name and the time on one line (owner, 22/12: the name sat above the time).
      const chatLines = await page.evaluate(() =>
        Array.from(document.querySelectorAll<HTMLElement>('[aria-label="Topics sidebar"] [data-row-name="chat"]'))
          .filter((n) => !n.closest(".row-words")?.querySelector('[data-testid="topic-preview"], [data-testid="topic-waiting-on"]'))
          .map((n) => {
            const row = n.closest<HTMLElement>('[role="treeitem"]');
            const time = row?.querySelector<HTMLElement>(".row-end .row-end-time");
            // A row with pills has no time in sight.
            if (!time || time.getClientRects().length === 0) return null;
            const a = n.getBoundingClientRect();
            const b = time.getBoundingClientRect();
            return Math.abs(a.top + a.height / 2 - (b.top + b.height / 2));
          })
          .filter((d): d is number => d !== null),
      );
      expect(chatLines.length, "chat rows without a preview measured").toBeGreaterThan(0);
      expect(Math.max(...chatLines), `name and time on one line: ${JSON.stringify(chatLines)}`).toBeLessThanOrEqual(1.5);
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
      // This project has cards awaiting you, one in work and two queued: the row carries them all, its label each state.
      await expect(boardChip).toHaveAttribute("data-total", String(REVIEW_CARDS + 3), { timeout: 20_000 });
      // It says who waits for you, then who works; the sum is in its label.
      expect(await boardChip.locator("[data-count]").evaluateAll((l) => l.map((n) => [(n as HTMLElement).dataset.kind, n.textContent]))).toEqual([["wait", String(REVIEW_CARDS)], ["working", "1"]]);
      await expect(boardChip).toHaveAttribute("data-urgent", "true");
      await expect(boardChip).toHaveAccessibleName(/1/);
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
      expect(nav.map((n) => n.id).sort(), "both nav tiles drawn").toEqual(["sidebar-agents", "sidebar-board-generale"]);
      expect(new Set(nav.map((n) => n.top)).size, `nav tiles on one line: ${JSON.stringify(nav)}`).toBe(1);
      // On a phone one step under the edge, or under the clock (MOBILE-CHROME-07).
      if (vp.width < 768) expect(await page.getByTestId("sidebar-agents").evaluate((el) => el.getBoundingClientRect().top)).toBeCloseTo(vp.sat + 6, 0);
      // One line of glyph and name: 44 under a finger, 32 with a mouse.
      for (const n of nav) expect(Math.min(n.w, n.h), `${n.id} is ${n.w.toFixed(0)}x${n.h.toFixed(0)}`).toBeGreaterThanOrEqual(vp.touch ? 43.5 : 31.5);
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
        const projectIsland = toggle?.closest<HTMLElement>("[data-project-island]");
        const islandStyle = projectIsland ? getComputedStyle(projectIsland) : null;
        const outer = islandStyle ? [islandStyle.marginTop, islandStyle.marginRight, islandStyle.marginBottom, islandStyle.marginLeft].map((v) => parseFloat(v)) : null;
        return {
          outer,
          parent: read(toggle?.closest<HTMLElement>("[data-tab-state]"), toggle?.closest<HTMLElement>("[data-project-island]")),
          section: read(files, files?.closest<HTMLElement>("[data-section-island]")),
        };
      }, OPEN);
      test.info().annotations.push({ type: "flush", description: JSON.stringify(flush) });
      if (!vp.touch) {
        await page.getByTestId("sidebar-agents").click();
        // The pointer off the tiles: the shot is the tiles at rest, the circle lit by focus.
        await page.mouse.move(vp.width - 20, vp.height - 20);
      }
      await expect(page.getByTestId("sidebar-agents")).toHaveAttribute("data-tab-state", "open");
      await waitForLayoutSettled(page, '[aria-label="Topics sidebar"]');
      if (SHOTS) {
        mkdirSync(SHOTS, { recursive: true });
        await page.screenshot({ path: join(SHOTS, `${vp.name}.png`) });
        const nav = (await page.getByTestId("sidebar-nav-row").boundingBox())!;
        const top = Math.max(0, nav.y - 8);
        await page.screenshot({ path: join(SHOTS, `${vp.name}-nav.png`), clip: { x: Math.max(0, nav.x - 8), y: top, width: nav.width + 16, height: Math.min(vp.height - top, 360) } });
        // The other layout tried for the tiles (running work in the tooltip only), for the same scene.
        const other = await page.addStyleTag({ content: '[data-testid="sidebar-nav-row"] [data-testid="board-count-in_progress"], [data-testid="sidebar-agents-work"] { display: none !important; }' });
        await page.getByTestId("sidebar-nav-row").screenshot({ path: join(SHOTS, `${vp.name}-tiles-b.png`) });
        await other.evaluate((el) => (el as Element).remove());
      }
      const rhythm = await page.evaluate((project) => {
        const bar = document.querySelector<HTMLElement>('[aria-label="Topics sidebar"]')!;
        const island = bar.querySelector<HTMLElement>(`[data-testid="project-toggle-${project}"]`)!.closest<HTMLElement>("[data-project-island]")!;
        const rows = Array.from(island.querySelectorAll<HTMLElement>('[role="treeitem"], [data-testid="topic-card-row"]'))
          .map((el) => el.getBoundingClientRect()).filter((r) => r.height > 0);
        const card = island.getBoundingClientRect();
        const header = island.firstElementChild!.getBoundingClientRect();
        const nameLeft = (el: Element | null) => el?.getBoundingClientRect().left ?? null;
        const projectName = nameLeft(island.querySelector('[data-row-name="project"]'))!;
        const nav = bar.querySelector('[data-testid="sidebar-nav-row"]')!.getBoundingClientRect();
        const cards = Array.from(bar.querySelectorAll<HTMLElement>("[data-project-island]")).map((c) => c.getBoundingClientRect());
        // A row ends with its pills or, with none, with its time.
        const times = Array.from(island.querySelectorAll<HTMLElement>(".row-counts, .row-end .row-end-time")).filter((t) => t.getClientRects().length > 0 && t.textContent).map((t) => card.right - t.getBoundingClientRect().right);
        const round = (x: number) => Math.round(x * 10) / 10;
        // The drawn box of a row: its rectangle less the transparent edge that keeps two grounds apart.
        const drawnRows = (inside: Element) => Array.from(inside.querySelectorAll<HTMLElement>('[role="treeitem"], [data-testid="topic-card-row"]'))
          .map((el) => ({ el, r: el.getBoundingClientRect(), cs: getComputedStyle(el) })).filter(({ r }) => r.height > 0)
          .map(({ el, r, cs }) => ({ el, left: r.left, right: r.right, top: r.top + parseFloat(cs.borderTopWidth), bottom: r.bottom - parseFloat(cs.borderBottomWidth) }));
        const drawn = drawnRows(island);
        // Every distance the eye meets going down the list, each with its two ends: the tiles, the projects (an open
        // one is its card, a folded one its row), and inside every open card its header, its rows and its bottom edge.
        const gaps: Array<{ from: string; to: string; px: number }> = [];
        const projects = Array.from(bar.querySelectorAll<HTMLElement>('[data-testid^="project-toggle-"]'))
          .map((t) => ({ name: t.dataset.testid!.replace("project-toggle-", ""), el: t.closest<HTMLElement>("[data-project-island]") ?? t.closest<HTMLElement>(".row-card")! }))
          .map((p) => ({ ...p, r: p.el.getBoundingClientRect() })).sort((a, b) => a.r.top - b.r.top);
        let above = { name: "tiles", bottom: nav.bottom };
        for (const p of projects) {
          gaps.push({ from: above.name, to: `project ${p.name}`, px: round(p.r.top - above.bottom) });
          above = { name: `project ${p.name}`, bottom: p.r.bottom };
          if (!p.el.matches("[data-project-island]")) continue;
          let row = { name: `${p.name} header`, bottom: p.el.firstElementChild!.getBoundingClientRect().bottom };
          for (const d of drawnRows(p.el)) {
            const name = d.el.querySelector("[data-row-name]")?.textContent?.trim() || d.el.title;
            gaps.push({ from: row.name, to: name, px: round(d.top - row.bottom) });
            row = { name, bottom: d.bottom };
          }
          gaps.push({ from: row.name, to: `${p.name} bottom edge`, px: round(p.r.bottom - row.bottom) });
        }
        const nested = drawn.filter(({ el }) => el.dataset.testid === "topic-card-row");
        const opener = drawn[drawn.indexOf(nested[0]!) - 1]!;
        // What a ground looks like over the card: 0 black, 255 white.
        const shade = (el: Element) => {
          const ctx = document.createElement("canvas").getContext("2d")!;
          for (const c of ["#ececec", getComputedStyle(island).backgroundColor, getComputedStyle(el).backgroundColor]) { ctx.fillStyle = c; ctx.fillRect(0, 0, 1, 1); }
          return ctx.getImageData(0, 0, 1, 1).data[0]!;
        };
        const openChats = drawn.filter(({ el }) => el.classList.contains("open-tab-row") && el.querySelector('[data-row-name="chat"]'));
        return {
          gaps,
          // The sides: every row of the card ends on one line, the first level starts on one line, and a nested card
          // starts under the name of the chat that opened it.
          rightInsets: drawn.map((d) => round(card.right - d.right)),
          leftInsets: drawn.filter((d) => !nested.includes(d)).map((d) => round(d.left - card.left)),
          nestedOffName: nested.map((d) => round(nameLeft(d.el.firstElementChild)! - nameLeft(opener.el.querySelector('[data-row-name="chat"]'))!)),
          openChatInset: openChats.map((d) => [round(d.left - card.left), round(card.right - d.right)]),
          openChatShade: openChats.map((d) => shade(d.el)),
          headerShade: shade(island.firstElementChild!),
          tileHeights: Array.from(bar.querySelectorAll('[data-testid="sidebar-nav-row"] > [role="treeitem"]')).map((t) => round(t.getBoundingClientRect().height)),
          rowHeights: rows.map((r) => round(r.height)),
          rowPitch: rows.slice(1).map((r, i) => round(r.top - rows[i]!.top)),
          nameIndent: Array.from(island.querySelectorAll('[data-row-name="chat"]'))
            // A chat with children leads with its chevron, which is what sits on the column.
            .filter((n) => !n.closest('[role="treeitem"]')!.querySelector("[aria-expanded]")).map((n) => round(nameLeft(n)! - projectName)),
          aboveFirstRow: round(rows[0]!.top - header.bottom),
          belowLastRow: round(card.bottom - rows[rows.length - 1]!.bottom),
          tilesToCard: round(cards[0]!.top - nav.bottom),
          timeFromCardEdge: times.map(round),
        };
      }, OPEN);
      // eslint-disable-next-line no-console -- the measurement is the proof the card asks for, read from the CI log
      console.log(`[rhythm ${vp.name}] ${JSON.stringify(rhythm)}`);
      if (SHOTS) writeFileSync(join(SHOTS, `${vp.name}.json`), JSON.stringify(rhythm, null, 2));
      // LAYOUT-47, with the transparent edge that is still the row's target: 32 with a mouse and 40 under a
      // finger, with one line of text or two.
      const heights = vp.touch ? [44] : [34];
      expect(rhythm.rowHeights.filter((h) => !heights.some((x) => Math.abs(h - x) <= 0.5)), `row heights ${JSON.stringify(rhythm)}`).toEqual([]);
      // Owner, 22/12: "the spaces are not even". One distance inside a project, at every width (header, rows open, closed,
      // with a preview, nested cards, the card's edge), and one between the cards of the column. On a phone the doors are
      // flush over the first card: their air is inside them.
      const step = projectStep(vp.touch);
      const due = (g: { from: string; to: string }) => (g.from === "tiles" ? (vp.width < 768 ? -2 : COLUMN_GAP) : g.to.startsWith("project ") ? COLUMN_GAP : step);
      expect(rhythm.gaps.filter((g) => Math.abs(g.px - due(g)) > 0.5), `one gap inside a project, one between cards ${JSON.stringify(rhythm.gaps)}`).toEqual([]);
      const measured = new Set(rhythm.gaps.flatMap((g) => [g.from, g.to]));
      for (const block of ["tiles", `project ${OPEN}`, `project ${CLOSED}`, `project ${NO_TASKS}`, `${OPEN} header`, ...OPEN_CHATS, ...NO_TASKS_CHATS, "Sistemare il footer", "Testi della home", `${OPEN} bottom edge`]) {
        expect([...measured], "the block is among the measured ones").toContain(block);
      }
      expect(Math.max(...rhythm.rightInsets) - Math.min(...rhythm.rightInsets), `rows end on one line ${JSON.stringify(rhythm)}`).toBeLessThanOrEqual(0.5);
      expect(Math.max(...rhythm.leftInsets) - Math.min(...rhythm.leftInsets), `first-level rows start on one line ${JSON.stringify(rhythm)}`).toBeLessThanOrEqual(0.5);
      expect(rhythm.nestedOffName.length, "nested cards measured").toBe(2);
      expect(Math.max(...rhythm.nestedOffName.map(Math.abs)), `nested cards under their chat's name ${JSON.stringify(rhythm)}`).toBeLessThanOrEqual(1);
      // Owner, 22/12 (desktop): as wide and as grey as the header, the chats read as projects. 4px in; a lighter ground.
      if (!vp.touch) {
        expect(rhythm.openChatInset.length, "open chats measured").toBe(OPEN_CHATS.length);
        for (const side of rhythm.openChatInset.flat()) expect(Math.abs(side - 4), `open chats 4px inside the card ${JSON.stringify(rhythm)}`).toBeLessThanOrEqual(0.5);
        for (const s of rhythm.openChatShade) expect(s, `open chats lighter than the header ${JSON.stringify(rhythm)}`).toBeGreaterThan(rhythm.headerShade + 8);
      }
      // Chat names on the project name's column, times on one right column.
      expect(Math.max(...rhythm.nameIndent.map(Math.abs)), `chat names on the project's column ${JSON.stringify(rhythm)}`).toBeLessThanOrEqual(1);
      expect(Math.max(...rhythm.timeFromCardEdge) - Math.min(...rhythm.timeFromCardEdge), `one time column ${JSON.stringify(rhythm)}`).toBeLessThanOrEqual(1);
      expect(Math.abs(rhythm.aboveFirstRow - rhythm.belowLastRow), `same margin above and below ${JSON.stringify(rhythm)}`).toBeLessThanOrEqual(0.5);
      expect(Math.max(...rhythm.tileHeights), `tiles no taller than two lines ${JSON.stringify(rhythm)}`).toBeLessThanOrEqual(44.5);

      // The three tiles: glyph and name of each at one height, equal widths, and the
      // Board counts beside the glyph do not push it off the tile's centre.
      const tiles = await page.evaluate(() =>
        Array.from(document.querySelectorAll<HTMLElement>('[data-testid="sidebar-nav-row"] > [role="treeitem"]')).map((el) => {
          const t = el.getBoundingClientRect();
          const g = el.querySelector("svg")!.getBoundingClientRect();
          const label = el.querySelector<HTMLElement>("[data-row-name]");
          const shown = !!label && getComputedStyle(label).display !== "none";
          // Every badge and indicator the tile draws (and the closing circle): none
          // may cover the glyph (owner, 18/12: «26» sat on the Automazioni glyph).
          const marks = Array.from(el.querySelectorAll<HTMLElement>('[data-notification-count], [data-testid^="board-count-"], [data-testid="sidebar-board-brake"], [data-testid="sidebar-agents-work"], [data-testid="sidebar-automations-down"], [data-testid="row-close-tab"]'))
            // The closing command is judged by its visible circle: its button is the finger target, not ink.
            .map((m) => ({ m, r: (m.dataset.testid === "row-close-tab" ? m.firstElementChild ?? m : m).getBoundingClientRect() }))
            .filter(({ r }) => r.width > 0 && r.height > 0)
            .map(({ m, r }) => ({
              id: m.dataset.testid ?? m.tagName,
              overlap: Math.max(0, Math.min(r.right, g.right) - Math.max(r.left, g.left)) * Math.max(0, Math.min(r.bottom, g.bottom) - Math.max(r.top, g.top)),
            }));
          return {
            id: el.dataset.testid ?? "",
            w: t.width,
            h: t.height,
            marks,
            glyphTop: g.top - t.top,
            // What the tile says, left to right: from its own left edge.
            glyph: [g.left - t.left, g.right - t.left],
            name: shown ? [label!.getBoundingClientRect().left - t.left, label!.getBoundingClientRect().right - t.left] : null,
            nameOffLine: shown ? (label!.getBoundingClientRect().top + label!.getBoundingClientRect().bottom) / 2 - (g.top + g.height / 2) : 0,
            // The figures after the name, left to right.
            figures: Array.from(el.querySelectorAll<HTMLElement>(".nav-tile-badge, .nav-tile-side"))
              .map((f) => f.getBoundingClientRect()).filter((r) => r.width > 0).sort((a, b) => a.left - b.left)
              .map((r) => ({ from: r.left - t.left, to: r.right - t.left, offLine: r.top + r.height / 2 - (g.top + g.height / 2), tileRight: t.right - r.right })),
            // The drawn closing circle, read the same way.
            circle: (() => {
              const c = el.querySelector<HTMLElement>('[data-testid="row-close-tab"]');
              const r = c && (c.firstElementChild ?? c).getBoundingClientRect();
              return r?.width ? { from: r.left - t.left, offLine: r.top + r.height / 2 - (g.top + g.height / 2) } : null;
            })(),
            labelTop: shown ? label!.getBoundingClientRect().top - t.top : null,
            labelBottom: shown ? t.bottom - label!.getBoundingClientRect().bottom : null,
            // The name whole inside its tile (owner, 22/12: «Automazioni» was cut at both sides at 1440).
            labelOutside: shown ? Math.max(0, t.left - label!.getBoundingClientRect().left, label!.getBoundingClientRect().right - t.right) : 0,
            // The closing circle clear of the name (it almost touched «Agenti» at 375).
            circleGap: (() => {
              const c = el.querySelector<HTMLElement>('[data-testid="row-close-tab"]');
              if (!c?.getClientRects().length || !shown) return null;
              // The visible circle, not its button: the button keeps its full target (44 under a finger).
              const cr = (c.firstElementChild ?? c).getBoundingClientRect();
              const lr = label!.getBoundingClientRect();
              return Math.max(cr.left - lr.right, lr.left - cr.right, lr.top - cr.bottom);
            })(),
            closeTarget: (() => {
              const c = el.querySelector<HTMLElement>('[data-testid="row-close-tab"]')?.getBoundingClientRect();
              return c?.width ? Math.min(c.width, c.height) : null;
            })(),
          };
        }),
      );
      test.info().annotations.push({ type: "tiles", description: JSON.stringify(tiles) });
      const parent = flush.parent;
      expect(parent, "open project header measured").not.toBeNull();
      // The card itself keeps its air around it: 6px at the sides, 3px above and below.
      expect(flush.outer, "card outer margin measured").not.toBeNull();
      expect(flush.outer!.map(Math.round), `card keeps its outer spacing: ${JSON.stringify(flush.outer)}`).toEqual([3, 6, 3, 6]);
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
      // Glyph, name, figures: the order of every row, on one middle line, and the group in the middle of its tile.
      expect(tiles.find((t) => t.id === "sidebar-board-generale")!.figures.length, "the Board tile draws its figures").toBeGreaterThanOrEqual(1);
      for (const t of tiles) {
        const note = `${t.id}: ${JSON.stringify(t)}`;
        const parts = [t.glyph, ...(t.name ? [t.name] : []), ...t.figures.map((f) => [f.from, f.to])];
        for (let i = 1; i < parts.length; i++) {
          expect(parts[i]![0]! - parts[i - 1]![1]!, `one after the other, close: ${note}`).toBeGreaterThanOrEqual(1);
          expect(parts[i]![0]! - parts[i - 1]![1]!, `one after the other, close: ${note}`).toBeLessThanOrEqual(8);
        }
        expect(Math.abs(t.nameOffLine), `the name on the glyph's middle line: ${note}`).toBeLessThanOrEqual(1);
        for (const f of t.figures) {
          expect(Math.abs(f.offLine), `figures on the glyph's middle line: ${note}`).toBeLessThanOrEqual(1);
          expect(f.tileRight, `figures inside the tile: ${note}`).toBeGreaterThanOrEqual(0);
        }
        const end = parts[parts.length - 1]![1]!;
        // Under a finger there is no circle at rest (it is in the long-press menu); a mouse's one takes the figures' place.
        expect(Math.abs(t.glyph[0]! - (t.w - end)), `the group in the middle of its tile: ${note}`).toBeLessThanOrEqual(4);
        if (t.circle) expect(Math.abs(t.circle.offLine), `the closing circle on the middle line: ${note}`).toBeLessThanOrEqual(1);
      }
      if (vp.touch) expect(tiles.map((t) => t.circle), "no empty ring under a finger").toEqual(tiles.map(() => null));
      else expect(tiles.find((t) => t.id === "sidebar-agents")?.circle, "the open Agenti tile has its closing circle").not.toBeNull();
      if (!vp.touch) {
        // The tooltip says both counts, and a column too narrow for the two keeps only what asks for you.
        const board = page.getByTestId("sidebar-board-generale");
        await expect(board).toHaveAttribute("title", new RegExp(`${REVIEW_CARDS}.*1`));
        const narrow = await page.getByTestId("sidebar-nav-row").evaluate((row) => {
          row.style.width = "200px";
          const tile = row.querySelector<HTMLElement>('[data-testid="sidebar-board-generale"]')!;
          const t = tile.getBoundingClientRect();
          const badge = tile.querySelector('[data-testid="board-count-review"]')!.getBoundingClientRect();
          const work = tile.querySelector('[data-testid="board-count-in_progress"]')!.getBoundingClientRect();
          row.style.width = "";
          return { badge: badge.width, out: Math.max(t.left - badge.left, badge.right - t.right), work: work.width };
        });
        expect(narrow.badge, `narrow column: ${JSON.stringify(narrow)}`).toBeGreaterThan(0);
        expect(narrow.out, `narrow column: ${JSON.stringify(narrow)}`).toBeLessThanOrEqual(0.5);
        expect(narrow.work, `narrow column: ${JSON.stringify(narrow)}`).toBe(0);
      }
      for (const t of tiles) expect(t.labelOutside, `${t.id} name inside its tile: ${JSON.stringify(t)}`).toBeLessThanOrEqual(0.5);
      for (const t of tiles) if (t.circleGap !== null) expect(t.circleGap, `${t.id} closing circle clear of the name: ${JSON.stringify(t)}`).toBeGreaterThanOrEqual(3);
      // Under a finger the closing button keeps its 44px target; only the circle in it is small.
      if (vp.touch) for (const t of tiles) if (t.closeTarget !== null) expect(t.closeTarget, `${t.id} closing target: ${JSON.stringify(t)}`).toBeGreaterThanOrEqual(43.5);
      for (const t of tiles) expect(t.marks.filter((m) => m.overlap > 0), `${t.id}: a badge or indicator covers the glyph: ${JSON.stringify(t)}`).toEqual([]);
      const badged = tiles.filter((t) => t.marks.some((m) => m.id === "board-count-review" || m.id === "sidebar-agents-waiting")).map((t) => t.id).sort();
      expect(badged, "the badges measured are the ones drawn").toEqual(["sidebar-agents", "sidebar-board-generale"]);
      const labelTops = tiles.map((t) => t.labelTop).filter((v): v is number => v !== null);
      if (labelTops.length) expect(spread(labelTops), `names at one height: ${JSON.stringify(tiles)}`).toBeLessThanOrEqual(1);
      // STATUSLINE-02: the tile counts open work only, a figure in a pill,
      // and every count lies inside the tile.
      const tile = page.getByTestId("sidebar-board-generale");
      await expect(tile.getByTestId("board-count-in_progress")).toHaveText("1");
      await expect(tile.locator('[data-testid="board-count-todo"], [data-testid="board-count-done"], [data-testid="board-count-backlog"]')).toHaveCount(0);
      // Every figure of the row: one height, on the glyph's line, clear of the closing circle.
      const pills = await page.evaluate(() =>
        Array.from(document.querySelectorAll<HTMLElement>('[data-testid="sidebar-nav-row"] > [role="treeitem"]')).flatMap((tileEl) => {
          const t = tileEl.getBoundingClientRect();
          const circle = tileEl.querySelector('[data-testid="row-close-tab"] > *');
          const c = circle && getComputedStyle(circle.closest(".row-actions")!).opacity !== "0" ? circle.getBoundingClientRect() : null;
          return Array.from(tileEl.querySelectorAll<HTMLElement>('[data-notification-count], [data-testid="board-count-in_progress"]')).map((m) => {
            const r = m.getBoundingClientRect();
            // A figure that gave way to the circle is not drawn: nothing covers it.
            const drawn = getComputedStyle(m).opacity !== "0";
            return {
              id: m.dataset.testid, top: r.top - t.top, h: r.height,
              onCircle: c && drawn ? Math.max(0, Math.min(r.right, c.right) - Math.max(r.left, c.left)) * Math.max(0, Math.min(r.bottom, c.bottom) - Math.max(r.top, c.top)) : 0,
            };
          });
        }),
      );
      expect(spread(pills.map((p) => p.top)), `figures at one height: ${JSON.stringify(pills)}`).toBeLessThanOrEqual(1);
      for (const p of pills) expect(Math.abs(p.h - 16), `one shape: ${JSON.stringify(p)}`).toBeLessThanOrEqual(0.5);
      for (const p of pills) expect(p.onCircle, `the closing circle covers a figure: ${JSON.stringify(p)}`).toBe(0);
      const counts = await tile.evaluate((el) => {
        const t = el.getBoundingClientRect();
        return Array.from(el.querySelectorAll<HTMLElement>('[data-testid^="board-count-"]')).map((c) => {
          const r = c.getBoundingClientRect();
          return { id: c.dataset.testid, n: c.textContent?.trim() ?? "", out: Math.max(t.left - r.left, r.right - t.right, t.top - r.top, r.bottom - t.bottom) };
        });
      });
      expect(counts.length, `at most two counts: ${JSON.stringify(counts)}`).toBeLessThanOrEqual(2);
      for (const c of counts) {
        expect(c.n, `${c.id} shows its figure: ${JSON.stringify(c)}`).toMatch(/^\d+$/);
        expect(c.out, `${c.id} sticks out of the Board tile`).toBeLessThanOrEqual(0.5);
      }

      // The old Kanban row stays gone; the cards are counted only in the row of the chat that opened them.
      await expect(page.getByText(/Kanban del progetto|Project Kanban/)).toHaveCount(0);
      await expect(page.getByTestId("topic-cards-chip")).toHaveCount(1);
      await expect(page.getByTestId("topic-cards-nest")).toHaveCount(0);

      expect(closed.island, "a closed project is a plain row, not a card").toBe(false);

      // Folded, the project keeps its chip.
      if (!vp.touch) {
        const fold = page.locator(`[aria-label="Topics sidebar"] button[aria-label="Comprimi ${OPEN}"]`);
        await fold.click();
        await expect(boardChip).toBeVisible();
        await waitForLayoutSettled(page, '[aria-label="Topics sidebar"]');
        await projectRow(page, OPEN).hover();
        expectOnNameLine(await placeOfChip(page, OPEN), false);
        await page.locator(`[aria-label="Topics sidebar"] button[aria-label="Espandi ${OPEN}"]`).click();
        // The chip re-measures while the row reopens: read it once it is still.
        await waitForLayoutSettled(page, '[aria-label="Topics sidebar"]');
      }

      // The chip opens the board filtered on the project, without folding it:
      // the kanban inside THIS project's window, not the general one.
      const projectBoard = page.locator(`[data-testid="project-window"][data-project-path="${paths[OPEN]}"]`).getByTestId("kanban-board");
      await expect(projectBoard).toHaveCount(0);
      // With a mouse the row's circle is over its last chip: the board is in the menu.
      if (vp.touch) await boardChip.click();
      else { await projectRow(page, OPEN).click({ button: "right" }); await page.getByTestId("project-open-board").click(); }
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

  // Three numbers of two digits: the pill carries the two that matter, its label says them all, a press or its menu opens the board.
  // Last on purpose: it adds cards to the board the tests above count.
  test("three two-digit counts: who waits and who works on the row, all of them in its label", async ({ page, request }) => {
    test.info().annotations.push({ type: "spec", description: "LAYOUT-43" });
    const board = boardIdFor(paths[OPEN]!);
    for (const status of ["review", "in_progress", "todo"]) {
      for (let i = 1; i <= 12; i++) {
        await ensureBoardProject(request, board);
        const res = await request.post(`${E2E_BASE}/api/boards/${board}/tasks`, { data: { text: `${status} ${i}`, status } });
        expect(res.ok(), `card ${status} ${i} created`).toBe(true);
        const id = ((await res.json()) as { id: string }).id;
        tasks.push([board, id]);
        if (status === "in_progress") await putAgentOnCard(request, id);
        // A queued card counts as pending only while it waits on something.
        if (status === "todo") {
          const bound = await request.post(`${E2E_BASE}/api/test/tasks/${id}/bind-topic`, { data: { topicId: ids[OPEN]![0]!, dispatchState: "waiting" } });
          expect(bound.ok(), `card ${status} ${i} set waiting`).toBe(true);
        }
      }
    }
    for (const [width, touch] of [[1440, false], [375, true]] as const) {
      const context = await page.context().browser()!.newContext({ storageState: SIDE_TABS, viewport: { width, height: 850 }, hasTouch: touch, isMobile: touch });
      const other = await context.newPage();
      await resetPaneStore(request, []);
      await seedProjectPane(request, paths[OPEN]!);
      await seedProjectInnerChats(request, paths[OPEN]!, ids[OPEN]!);
      await other.goto(`${E2E_BASE}/?windowChrome=mac`);
      const chip = other.getByTestId(`project-board-${OPEN}`);
      await expect(chip).toHaveAttribute("data-total", /^\d{2}$/, { timeout: 20_000 });
      const figures = chip.locator("[data-count]");
      // Waited for: the sum comes with the cards, its two parts once the board of the project is known.
      await expect.poll(() => figures.evaluateAll((l) => l.map((n) => (n as HTMLElement).dataset.kind)), { message: "one pill, two numbers at most" }).toEqual(["wait", "working"]);
      for (const n of await figures.all()) await expect(n).toHaveText(/^\d{2}$/);
      for (const colorScheme of ["light", "dark"] as const) {
        await other.emulateMedia({ colorScheme });
        for (const n of await figures.all()) expect(await paintedContrast(n), `${colorScheme}: ${await n.getAttribute("data-kind")}`).toBeGreaterThanOrEqual(AA_TESTO);
      }
      await expect.poll(async () => ((await chip.getAttribute("aria-label")) ?? "").match(/\b\d{2}\b/g)?.length, { message: "the sum and every state in the label" }).toBe(4);
      await waitForLayoutSettled(other, '[aria-label="Topics sidebar"]');
      // At rest: under the pointer the end of a long name fades under the «+» (LAYOUT-46).
      const cut = await projectRow(other, OPEN).locator('[data-row-name="project"]').evaluate((n) => n.scrollWidth - n.clientWidth);
      expect(cut, "the name is read in full").toBeLessThanOrEqual(0);
      if (!touch) await projectRow(other, OPEN).hover();
      expectOnNameLine(await placeOfChip(other, OPEN), touch);
      await other.screenshot({ path: test.info().outputPath(`three-counts-${width}.png`) });
      // With a mouse the row's circle is over its last pill: the board is in the menu.
      if (touch) await chip.tap();
      else { await projectRow(other, OPEN).click({ button: "right" }); await other.getByTestId("project-open-board").click(); }
      await expect(other.getByTestId("kanban-board").first()).toBeVisible({ timeout: 15_000 });
      await context.close();
    }
  });
});
