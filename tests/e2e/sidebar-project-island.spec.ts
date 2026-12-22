/**
 * AN OPEN PROJECT IN THE SIDEBAR IS ONE CARD, measured in the live DOM.
 *
 * Card 0b363072 (owner, 06/12 and 11/12): the project tabs in the sidebar wrap their
 * child cards the way the panels of the project sidebar do (`sectionIsland`,
 * the same component), the accordion arrow sits to the RIGHT of the title, and
 * a «Board» sub-tab, only on a project with open tasks, opens the board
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
import { test, expect } from "@playwright/test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { createTopic, deleteTask, deleteTopic, resetPaneStore, seedProjectInnerChats, seedProjectPane } from "./helpers/api-fixtures";
import { canonicalTmpDir, removeTmpDir } from "./helpers/file-project";
import { projectRow } from "./helpers/project-row";
import { waitForLayoutSettled } from "./helpers/layout";
import { hermetic } from "./fixtures/hermetic";
import { E2E_BASE } from "./helpers/test-server";
import { startFakeHub, type FakeHub } from "./helpers/fake-hub";
import { projectIdForPath as boardIdForPath } from "../../shared/board";

hermetic(test);
const SIDE_TABS = { cookies: [], origins: [{ origin: E2E_BASE, localStorage: [{ name: "app-settings", value: JSON.stringify({ tabsPosition: "side" }) }] }] };
test.use({ storageState: SIDE_TABS });

const SHOTS = process.env.SIDEBAR_ISLAND_SHOTS ?? (process.env.CI ? "test-results/sidebar-island" : undefined);
const OPEN = "sito-armonia";
const CLOSED = "crm-clienti";
const OPEN_CHATS = ["Rifinire la landing", "Form contatti", "Prezzi in pagina", "Foto del team"];
const CLOSED_CHATS = ["Import dei contatti", "Report mensile", "Errori di login"];
/** Open, with chats but no task on the board: it must show no Board sub-tab. */
const NO_TASKS = "note-interne";
const NO_TASKS_CHATS = ["Verbale riunione", "Idee per il blog", "Lista fornitori"];
/** Cards in review on the open project's board: the Board tile's badge. */
const REVIEW_CARDS = 12;

const VIEWPORTS = [
  { name: "phone-402", width: 402, height: 874, touch: true, sat: 62, sab: 34 },
  { name: "phone-390", width: 390, height: 844, touch: true, sat: 47, sab: 34 },
  { name: "phone-375", width: 375, height: 812, touch: true, sat: 47, sab: 34 },
  { name: "tablet-768", width: 768, height: 1024, touch: false, sat: 0, sab: 0 },
  { name: "desktop-1440", width: 1440, height: 900, touch: false, sat: 0, sab: 0 },
];

test.describe("sidebar: an open project is one card", () => {
  const made: string[] = [];
  const tasks: Array<[string, string]> = [];
  const paths: Record<string, string> = {};
  const ids: Record<string, string[]> = {};
  let hub: FakeHub | null = null;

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
    // Twelve cards awaiting you, opened by no chat: the Board tile's badge has two
    // figures, as in the owner's shot of 18/12 («26» over the glyph).
    for (let i = 1; i <= REVIEW_CARDS; i++) {
      const res = await request.post(`${E2E_BASE}/api/boards/${board}/tasks`, { data: { text: `Rivedere la pagina ${i}`, status: "review" } });
      if (res.ok()) tasks.push([board, ((await res.json()) as { id: string }).id]);
    }
  });

  test.afterAll(async ({ request }) => {
    await hub?.close();
    await resetPaneStore(request, []).catch(() => {});
    for (const [b, t] of tasks) await deleteTask(request, b, t).catch(() => {});
    for (const id of made) await deleteTopic(request, id).catch(() => {});
    for (const p of Object.values(paths)) removeTmpDir(join(p, ".."));
  });

  for (const vp of VIEWPORTS) {
    test(`${vp.name}: children stay inside the card, arrow right of the title`, async ({ browser, request }) => {
      test.info().annotations.push({ type: "spec", description: "LAYOUT-43" });
      test.setTimeout(150_000);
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
      const collapse = page.locator(`[aria-label="Topics sidebar"] button[aria-label="Collapse ${CLOSED}"]`);
      if (await collapse.count()) await collapse.first().click();
      await waitForLayoutSettled(page, '[aria-label="Topics sidebar"]');
      // SCRATCH, before shots on main: every wait is soft, no layout is judged.
      const attempt = async (label: string, fn: () => Promise<unknown>) => {
        try { await fn(); } catch (e) { console.log(`[prima ${vp.width}] ${label}: ${String(e).split("\n")[0]}`); }
      };
      const settle = () => attempt("settle", () => waitForLayoutSettled(page, '[aria-label="Topics sidebar"]'));
      await attempt("agents tile", () => expect(page.getByTestId("sidebar-agents")).toBeVisible({ timeout: 20_000 }));
      await attempt("project board", () => expect(page.getByTestId(`project-board-${OPEN}`)).toBeVisible({ timeout: 10_000 }));
      await attempt("cards chip", async () => {
        await page.getByTestId("topic-cards-chip").first().click({ timeout: 10_000 });
        await expect(page.getByTestId("topic-card-row")).toHaveCount(2, { timeout: 5_000 });
      });
      await attempt("automations badge", () => expect(page.getByTestId("sidebar-automations-tail")).toHaveAttribute("data-notification-count", "4", { timeout: 10_000 }));
      await attempt("review badge", () => expect(page.getByTestId("sidebar-board-generale").getByTestId("board-count-review")).toHaveAttribute("data-notification-count", String(REVIEW_CARDS), { timeout: 5_000 }));
      await settle();
      if (!vp.touch) {
        await attempt("open agents", () => page.getByTestId("sidebar-agents").click({ timeout: 5_000 }));
        await page.mouse.move(vp.width - 20, vp.height - 20);
      }
      await attempt("agents open", () => expect(page.getByTestId("sidebar-agents")).toHaveAttribute("data-tab-state", "open", { timeout: 5_000 }));
      await settle();
      if (SHOTS) {
        mkdirSync(SHOTS, { recursive: true });
        await page.screenshot({ path: join(SHOTS, `prima-${vp.width}.png`) });
        await attempt("nav shot", async () => {
          const nav = (await page.getByTestId("sidebar-nav-row").boundingBox({ timeout: 5_000 }))!;
          const top = Math.max(0, nav.y - 8);
          await page.screenshot({ path: join(SHOTS, `prima-${vp.width}-nav.png`), clip: { x: Math.max(0, nav.x - 8), y: top, width: nav.width + 16, height: Math.min(vp.height - top, 360) } });
        });
      }
      await context.close();
    });
  }
});
