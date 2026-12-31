/**
 * The project's name wins its row: no quota on it, one capsule of counts and one
 * end; the name does not move when a number comes or is read.
 * The seven names, the numbers beside them and the two widths are the ones
 * read on a live Topics where every one of them was cut.
 *
 * @covers LAYOUT-46
 */
import { mkdirSync } from "node:fs";
import { expect, test } from "@playwright/test";
import { goToApp } from "./helpers";
import { createTopic, deleteTask, deleteTopic, seedProjectInnerChats, seedProjectPane, resetPaneStore } from "./helpers/api-fixtures";
import { attentionUpdated, stageAttention } from "./helpers/attention";
import { canonicalTmpRoot, E2E_BASE } from "./helpers/test-server";
import { openProjectUsage } from "./helpers/project-usage-level";
import { interceptWebSocket } from "./helpers/ws-helpers";
import { hermetic } from "./fixtures/hermetic";
import { projectIdForPath } from "../../shared/board";
import { QUOTA_SURFACES } from "../../shared/usage-shapes";

hermetic(test);
test.describe.configure({ mode: "serial", timeout: 150_000 });

const NAMES = ["Oscilloscopio3D", "topics-app", "katana-web", "darkroom", "pawmart-remake", "corso-ai-pontesempio", "armonia-site"];
const SHORT = "aia";
/** Longer than its row at 256: the name is cut, and the first sign still stands clear of it. */
const LONG = "corso-ai-pontesempio-terza-edizione-serale";
const ROOT = `${canonicalTmpRoot()}/e2e-name-wins-${Date.now().toString(36)}`;
const pathOf = (name: string) => `${ROOT}/${name}`;
const chats: Record<string, string> = {};
const cards: [string, string][] = [];

test.beforeAll(async ({ request }) => {
  await resetPaneStore(request, []);
  // The first one is the project in front, and the app reads the chat in front: one of the seven there would lose its
  // number, and with it the weight of its name, in the middle of a measure.
  for (const name of [SHORT, LONG, ...NAMES]) {
    mkdirSync(pathOf(name), { recursive: true });
    chats[name] = (await createTopic(request, `Chat ${name}`, { projectPath: pathOf(name) })).id;
    await seedProjectPane(request, pathOf(name));
    await seedProjectInnerChats(request, pathOf(name), [chats[name]!]);
    if (name === SHORT) continue;
    const board = projectIdForPath(pathOf(name));
    const res = await request.post(`${E2E_BASE}/api/boards/${board}/tasks`, { data: { text: "Rivedere la pagina", status: "review" } });
    expect(res.ok(), await res.text()).toBe(true);
    cards.push([board, ((await res.json()) as { id: string }).id]);
  }
});
test.afterAll(async ({ request }) => {
  for (const [board, id] of cards) await deleteTask(request, board, id).catch(() => {});
  for (const id of Object.values(chats)) await deleteTopic(request, id).catch(() => {});
});

for (const view of [
  { name: "the column at 256", width: 1440, height: 900, touch: false },
  { name: "the phone at 390", width: 390, height: 844, touch: true },
]) {
  test(`every name is whole and nothing beside it is cut (${view.name})`, async ({ browser }) => {
    const context = await browser.newContext({ viewport: { width: view.width, height: view.height }, hasTouch: view.touch, isMobile: view.touch, deviceScaleFactor: 2, colorScheme: "dark" });
    const page = await context.newPage();
    try {
      await page.addInitScript(() => {
        localStorage.setItem("app-settings", JSON.stringify({ ...JSON.parse(localStorage.getItem("app-settings") ?? "{}"), sidebarWidth: 256 }));
        // Three hours later: the time is a wide «3 h fa», not «ora».
        const now = Date.now.bind(Date);
        Date.now = () => now() + 3 * 3_600_000;
      });
      await page.route("**/api/usage/projects/quota", (route) => route.fulfill({ json: {
        cachedAt: new Date().toISOString(), quotaHistory: true,
        projects: [...NAMES, SHORT].map((n) => ({
          projectId: projectIdForPath(pathOf(n)), projectPath: pathOf(n), points24h: 5.2, points7d: 9, weighted24h: 1, weighted7d: 3, limit: 10,
          limitUnit: "points", limitValue: 10, measured24h: 5.2, brakePoints24h: 5.2, brakeCents24h: 0,
          surfaces: Object.fromEntries(QUOTA_SURFACES.map((s) => [s, { points24h: 0, points7d: 0 }])), topChats: [],
        })),
      } }));
      const ws = await interceptWebSocket(page, /\/ws(?:\?|$)/);
      await goToApp(page);
      const row = (name: string) => page.locator(".row-card", { has: page.getByTestId(`project-toggle-${name}`) });
      await expect(row(SHORT)).toBeVisible({ timeout: 30_000 });
      // Folded, a project says the state of what it hides; open, its rows say it.
      for (const name of NAMES) {
        const arrow = page.getByTestId(`project-chevron-${name}`);
        await expect(async () => {
          if ((await arrow.getAttribute("aria-expanded")) === "true") await arrow.click();
          await expect(arrow).toHaveAttribute("aria-expanded", "false", { timeout: 1_000 });
        }).toPass({ timeout: 20_000 });
      }
      const linux = await page.evaluate(() => /Linux/.test(navigator.platform));
      await expect(async () => {
        for (const name of NAMES) await stageAttention(ws, attentionUpdated(`topic:${chats[name]!}`, { state: "finished", unread: 2 }));
        for (const name of NAMES) {
          await expect(row(name).getByTestId("row-state")).toHaveAttribute("data-state", "unread", { timeout: 1_000 });
          await expect(page.getByTestId(`project-board-${name}`)).toBeVisible({ timeout: 1_000 });
        }
        const cuts = await Promise.all(NAMES.map(async (name) => [name, await row(name).locator('[data-row-name="project"]').evaluate((el) => el.scrollWidth - el.clientWidth)] as const));
        // Linux draws with a wider font than any device the app runs on, and the air before the first sign (8px) is the
        // name's to give. On a Mac and on Windows no letter is cut.
        expect(cuts.filter(([, cut]) => cut > (linux ? 22 : 0)), "names with letters cut, in px").toEqual([]);
      }).toPass({ timeout: 40_000 });
      for (const name of [SHORT, ...NAMES]) await expect(row(name), "the share of the limit is in the menu alone").not.toContainText("%");
      await page.screenshot({ path: test.info().outputPath(`names-${view.width}.png`) });
      // The words and the first sign after them never touch: seen at -8px on the live release of 29/12.
      const air = await page.evaluate((names) => names.map((name) => {
        const row = document.querySelector(`[data-testid="project-toggle-${name}"]`)!.closest(".row-card")!;
        const label = row.querySelector('[data-row-name="project"]')!;
        const words = document.createRange();
        words.selectNodeContents(label);
        const end = Math.min(words.getBoundingClientRect().right, label.getBoundingClientRect().right);
        return { name, air: Math.round((row.querySelector('[data-testid^="project-board-"]')!.getBoundingClientRect().left - end) * 10) / 10 };
      }), [LONG, ...NAMES]);
      console.log(`row-air ${view.width} ${JSON.stringify(air)}`);
      expect(air.filter((a) => a.air < 6), "names with no air before the first sign").toEqual([]);
      // Every row ends the same way: its pills or its time at the right edge. The sign is by the name.
      const ends = await page.locator('[aria-label="Topics sidebar"] .row-card:has(> .row-end)').evaluateAll((rows) => rows.map((row) => {
        const line = row.querySelector(":scope > .row-end")!.getBoundingClientRect();
        const inLine = (s: string) => { const r = row.querySelector(s)?.getBoundingClientRect(); return r && r.width > 0 && (s !== ".row-end-time" || r.top < line.bottom - 2) ? r : undefined; };
        const [pills, time] = [inLine(":scope > .row-counts"), inLine(".row-end-time")];
        const sign = row.querySelector(".state-sign")?.getBoundingClientRect();
        const name = row.querySelector("[data-row-name]")!;
        const words = document.createRange();
        words.selectNodeContents(name);
        const step = sign ? sign.left - Math.min(words.getBoundingClientRect().right, name.getBoundingClientRect().right) : 6;
        const edge = row.getBoundingClientRect().right - parseFloat(getComputedStyle(row).paddingRight) - parseFloat(getComputedStyle(row).borderRightWidth);
        return { name: row.querySelector("[data-row-name]")?.textContent, sign: !!sign, step: Math.round(step * 10) / 10, off: Math.round(edge - ((pills ?? time)?.right ?? edge)) };
      }));
      expect(ends.filter((e) => e.sign).length, "rows with a sign").toBeGreaterThanOrEqual(NAMES.length);
      expect(ends.filter((e) => Math.abs(e.step - 6) > 0.6 || Math.abs(e.off) > 1), "rows whose sign is off its name or whose end is off the edge").toEqual([]);

      // The state comes and goes (the chat is read, or finishes): the name turns 500 or 600 with its sign, and neither its
      // start nor the pill moves.
      const spots = () => page.evaluate((names) => names.map((name) => {
        const el = document.querySelector(`[data-testid="project-toggle-${name}"]`)!.closest(".row-card")!;
        const label = el.querySelector('[data-row-name="project"]')!;
        const [title, chip] = [label, el.querySelector('[data-testid^="project-board-"]')!].map((e) => e.getBoundingClientRect());
        return { name, lit: !!el.querySelector(".state-sign"), weight: getComputedStyle(label).fontWeight, at: [title!.x, chip!.x].map((v) => Math.round(v * 10) / 10) };
      }), NAMES);
      const staged = async (lit: boolean) => {
        let seen: Awaited<ReturnType<typeof spots>> = [];
        for (const name of NAMES) await stageAttention(ws, attentionUpdated(`topic:${chats[name]!}`, lit ? { state: "finished", unread: 2 } : { state: "idle" }));
        await expect.poll(async () => (seen = await spots()).map((s) => [s.lit, s.weight]), { timeout: 20_000 }).toEqual(NAMES.map(() => [lit, lit ? "600" : "500"]));
        return seen.map((s) => ({ name: s.name, at: s.at }));
      };
      const lit = await staged(true);
      expect(await staged(false), "the names and the capsules, with the sign and without").toEqual(lit);

      if (!view.touch) {
        // Under the pointer the name and its neighbours stay where they are, and the menu says the share of the limit.
        const name = row("Oscilloscopio3D").locator('[data-row-name="project"]');
        const chip = page.getByTestId("project-board-Oscilloscopio3D");
        const places = async () => Promise.all([name, chip].map(async (l) => { const b = (await l.boundingBox())!; return [b.x, b.width].map(Math.round); }));
        const before = await places();
        // A row drawn again loses the hover until the pointer moves: asked again until it holds.
        await expect(async () => {
          await page.mouse.move(700, 500);
          await name.hover();
          await expect(row("Oscilloscopio3D").locator("> .row-actions")).toHaveCSS("opacity", "1", { timeout: 1_000 });
        }).toPass({ timeout: 15_000 });
        expect(await places()).toEqual(before);
        await expect(chip, "the last capsule gives its place to the circle").toHaveCSS("opacity", "0");
        await name.click({ button: "right" });
        await openProjectUsage(page);
        await expect(page.getByTestId("project-row-facts")).toContainText("52% del limite");
        await expect(page.getByTestId("project-row-facts")).toContainText("Ultima attività");
      }
    } finally {
      await context.close();
    }
  });
}
