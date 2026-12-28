/**
 * The project's name wins its row: the quota gives way first, then the time,
 * whole and never clipped; what waits for the person and the unread stay.
 * The seven names, the numbers beside them and the two widths are the ones
 * read on a live Topics where every one of them was cut.
 *
 * @covers LAYOUT-46
 */
import { mkdirSync } from "node:fs";
import { expect, test, type Locator } from "@playwright/test";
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
const ROOT = `${canonicalTmpRoot()}/e2e-name-wins-${Date.now().toString(36)}`;
const pathOf = (name: string) => `${ROOT}/${name}`;
const chats: Record<string, string> = {};
const cards: [string, string][] = [];

test.beforeAll(async ({ request }) => {
  await resetPaneStore(request, []);
  // The first one is the project in front, and the app reads the chat in front: one of the seven there would lose its
  // number, and with it the weight of its name, in the middle of a measure.
  for (const name of [SHORT, ...NAMES]) {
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

/** How much of an element is on screen inside its row's clips: `whole`, `gone`, or the sliver in between. */
const drawn = (l: Locator) => l.evaluate((el) => {
  const box = el.getBoundingClientRect();
  const clip = el.closest(".project-yield, .row-tail")!.getBoundingClientRect();
  const w = Math.min(box.right, clip.right) - Math.max(box.left, clip.left);
  const h = Math.min(box.bottom, clip.bottom) - Math.max(box.top, clip.top);
  if (w <= 0.5 || h <= 0.5) return "gone";
  return w >= box.width - 0.5 && h >= box.height - 0.5 ? "whole" : `sliver ${w.toFixed(1)}x${h.toFixed(1)}`;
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
      await expect(row(SHORT).getByTestId("project-quota-meter")).toHaveText("52%", { timeout: 30_000 });
      const linux = await page.evaluate(() => /Linux/.test(navigator.platform));
      const state = () => Promise.all(NAMES.map(async (name) => {
        return { name, time: await drawn(row(name).locator(".project-yield-time")), quota: await drawn(row(name).locator(".project-yield-quota")) };
      }));
      await expect(async () => {
        for (const name of NAMES) await stageAttention(ws, attentionUpdated(`topic:${chats[name]!}`, { state: "finished", unread: 2 }));
        for (const name of NAMES) {
          await expect(row(name).locator("> .row-tail [data-notification-count]")).toBeVisible({ timeout: 1_000 });
          await expect(page.getByTestId(`project-board-${name}`)).toBeVisible({ timeout: 1_000 });
        }
        const cuts = await Promise.all(NAMES.map(async (name) => [name, await row(name).locator('[data-row-name="project"]').evaluate((el) => el.scrollWidth - el.clientWidth)] as const));
        const seen = await state();
        // Linux draws with a wider font than any device the app runs on: there a name may still not fit, once all that
        // gives way is gone (on the phone the quota alone: the end of the row is one fixed column). On a Mac and on Windows
        // no letter is cut.
        const roomSpent = (name: string) => linux && seen.some((s) => s.name === name && (view.touch || s.time === "gone") && s.quota === "gone");
        expect(cuts.filter(([name, cut]) => cut > 0 && !roomSpent(name)), "names with letters cut, in px").toEqual([]);
        for (const s of seen) {
          expect([s.time, s.quota].every((d) => d === "whole" || d === "gone"), JSON.stringify(seen)).toBe(true);
          // The quota goes first: it is never there without the time.
          if (s.quota === "whole") expect(s.time, JSON.stringify(seen)).toBe("whole");
        }
      }).toPass({ timeout: 40_000 });
      await page.screenshot({ path: test.info().outputPath(`names-${view.width}.png`) });
      test.info().annotations.push({ type: "yielded", description: JSON.stringify(await state()) });
      // Every row ends the same way: the count, then the time at the right edge; the time gone, the count is there.
      const readEnds = () => page.locator('[aria-label="Topics sidebar"] .row-card:has(> .row-tail)').evaluateAll((rows) => rows.map((row) => {
        const tail = row.querySelector(":scope > .row-tail")!;
        const clip = tail.getBoundingClientRect();
        const seen = (el: Element | null) => { const b = el?.getBoundingClientRect(); return b && b.width > 0 && b.top < clip.bottom - 1 && b.bottom > clip.top + 1 ? b : null; };
        const [count, time] = [seen(tail.querySelector("[data-notification-count]")), seen(tail.querySelector(".tabular-nums:not([data-notification-count])"))];
        const edge = row.getBoundingClientRect().right - parseFloat(getComputedStyle(row).paddingRight) - parseFloat(getComputedStyle(row).borderRightWidth);
        const circle = [...row.querySelectorAll(":scope > .row-actions button")].at(-1)?.getBoundingClientRect();
        const plus = row.querySelector(':scope > .project-actions button')?.getBoundingClientRect();
        return {
          name: row.querySelector("[data-row-name]")?.textContent, count: !!count, time: !!time,
          order: !count || !time || count.right <= time.left, off: Math.round(edge - ((time ?? count)?.right ?? 0)),
          circle: circle && Math.round(circle.x + circle.width / 2), plus: plus && Math.round(plus.x + plus.width / 2),
        };
      }));
      let ends: Awaited<ReturnType<typeof readEnds>> = [];
      for (const name of NAMES) await stageAttention(ws, attentionUpdated(`topic:${chats[name]!}`, { state: "finished", unread: 2 }));
      await expect.poll(async () => (ends = await readEnds()).filter((e) => NAMES.includes(e.name ?? "") && e.count).length, { message: "projects with their number", timeout: 20_000 }).toBe(NAMES.length);
      expect(ends.filter((e) => e.count && e.time).length, "rows with both").toBeGreaterThan(NAMES.length);
      expect(ends.filter((e) => !e.order || Math.abs(e.off) > 1), "rows whose end is out of order or off the edge").toEqual([]);
      if (view.touch) {
        const projects = ends.filter((e) => e.plus !== undefined);
        expect(projects.length).toBeGreaterThanOrEqual(NAMES.length);
        expect(new Set(projects.map((e) => e.plus)).size, `one column of «+»: ${JSON.stringify(ends)}`).toBe(1);
        expect(new Set(ends.flatMap((e) => (e.circle === undefined ? [] : [e.circle]))).size, `one column of circles: ${JSON.stringify(ends)}`).toBe(1);
      }
      test.info().annotations.push({ type: "ends", description: JSON.stringify(ends) });
      // A short name leaves room: both are there.
      expect(await drawn(row(SHORT).locator(".project-yield-time"))).toBe("whole");
      expect(await drawn(row(SHORT).locator(".project-yield-quota"))).toBe("whole");

      // The number comes and goes (the chat is read, or finishes): the name turns 500 or 600, and nothing after it moves.
      const spots = () => page.evaluate((names) => names.map((name) => {
        const el = document.querySelector(`[data-testid="project-toggle-${name}"]`)!.closest(".row-card")!;
        const label = el.querySelector('[data-row-name="project"]')!;
        const [title, chip] = [label, el.querySelector('[data-testid^="project-board-"]')!].map((e) => e.getBoundingClientRect());
        return { name, count: !!el.querySelector(":scope > .row-tail [data-notification-count]"), weight: getComputedStyle(label).fontWeight, at: [title!.x, title!.width, chip!.x].map((v) => Math.round(v * 10) / 10) };
      }), NAMES);
      const staged = async (lit: boolean) => {
        let seen: Awaited<ReturnType<typeof spots>> = [];
        for (const name of NAMES) await stageAttention(ws, attentionUpdated(`topic:${chats[name]!}`, lit ? { state: "finished", unread: 2 } : { state: "idle" }));
        await expect.poll(async () => (seen = await spots()).map((s) => [s.count, s.weight]), { timeout: 20_000 }).toEqual(NAMES.map(() => [lit, lit ? "600" : "500"]));
        return seen.map((s) => ({ name: s.name, at: s.at }));
      };
      const lit = await staged(true);
      expect(await staged(false), "the names and the chips, with the number and without").toEqual(lit);

      if (!view.touch) {
        // Under the pointer the name and its neighbours stay where they are, and the name says what gave way.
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
        const rail = (await row("Oscilloscopio3D").locator("> .row-actions").boundingBox())!;
        const box = (await chip.boundingBox())!;
        expect(box.x + box.width, "the commands do not cover the board's chip").toBeLessThanOrEqual(rail.x);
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
