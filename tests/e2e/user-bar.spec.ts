/**
 * THE USER BAR SAYS WHAT EACH FIGURE IS, AND «SISTEMA» LIVES IN ITS MENU.
 *
 * Reported on 18/12: the card at the foot of the column showed «1.9 GB 12%»
 * and a yellow dot without saying what any of them was, the frame rate was
 * nowhere, and «Sistema» was a row of its own beside a second «Sistema» in the
 * menu. What is checked here, on the real app:
 *
 *   · memory, CPU and frame rate are chips with an icon and an accessible
 *     name that says, in a sentence, that they are Topics' own;
 *   · the frame rate carries its recent history as a sparkline;
 *   · the Mac's load is a separate mark, named as the Mac's;
 *   · the «Sistema» row is gone from the column, the menu has a «Sistema»
 *     entry that opens the System page, and the level that used to share its
 *     name is now «Activity» (Italian catalogue), on one line;
 *   · the version stays in sight at the foot of the menu, every label starts
 *     on one column, the problem badge leaves the initials and the name whole;
 *   · with problems > 0 a badge on the card says how many, without opening
 *     anything (22/11: nothing hidden).
 *
 * With `USER_BAR_SHOTS_DIR` set it also writes the delivery shots (foot of the
 * column and open menu, 375 and 1440, light and dark) into that folder: the
 * same test, run on the old bundle and the new one, gives the before/after.
 *
 * @covers STATUSLINE-04
 */
import { test, expect, type Page } from "@playwright/test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { hermetic } from "./fixtures/hermetic";
import { openPhoneHomeTools } from "./helpers/phone-home-tools";
import { populated, setSidebarWidth, stubIdentity, withMachineNumbers } from "./helpers/identity-stub";

hermetic(test);

const json = (body: unknown) => ({ status: 200, contentType: "application/json", body: JSON.stringify(body) });

const PROBLEMS = [
  { id: "job-without-agent:j1", type: "job-without-agent", severity: "error", sentence: "The scheduled job has no agent.", destination: { section: "jobs", ref: "j1" } },
  { id: "memory-unreceived:agent:gtm", type: "memory-unreceived", severity: "warning", sentence: "Nobody receives it.", destination: { section: "memory", agentId: "gtm" } },
];

async function stage(page: Page, problems: unknown[]) {
  await withMachineNumbers(page);
  await stubIdentity(page, populated());
  await page.route("**/api/system/agents-health*", (r) => r.fulfill(json({ problems, count: problems.length, types: [] })));
  await page.goto("/");
  const card = page.getByTestId("identity-me-profile");
  await expect(card).toBeVisible({ timeout: 20_000 });
  return card;
}

test.describe("the user bar", () => {
  test.use({ viewport: { width: 1440, height: 900 } });

  test("USERBAR-01: memory, CPU and frame rate are named chips, the frame rate has its history", async ({ page }) => {
    const card = await stage(page, []);
    const memory = card.getByTestId("figure-memory");
    const cpu = card.getByTestId("figure-cpu");
    const fps = card.getByTestId("figure-fps");
    await expect(memory).toHaveAttribute("aria-label", /^Memoria usata da Topics, app e server: ~?\d+(\.\d+)? (MB|GB)/, { timeout: 20_000 });
    await expect(cpu).toHaveAttribute("aria-label", /^Processore usato da Topics, app e server: \d+% di tutto il Mac/, { timeout: 20_000 });
    await expect(fps).toHaveAttribute("aria-label", /^Fluidità di Topics: \d+ fotogrammi al secondo/, { timeout: 20_000 });
    // The tooltip is the same sentence: one place words it.
    await expect(memory).toHaveAttribute("title", (await memory.getAttribute("aria-label"))!);
    // Each chip has its glyph: an icon for memory and CPU, the curve for frames.
    await expect(memory.locator("svg")).toHaveCount(1);
    await expect(cpu.locator("svg")).toHaveCount(1);
    await expect(fps.getByTestId("figure-fps-sparkline")).toBeVisible();
    await expect(fps.locator("polyline")).toHaveAttribute("points", /\d/);
    // The unit is written: a bare 60 was the «what is this number» report.
    await expect(fps).toContainText(/\d+fps$/);
    // The history grows: a second resting sample adds a minimum over a span.
    await expect(fps).toHaveAttribute("aria-label", /minimo \d+ negli ultimi \d+ (s|min)/, { timeout: 15_000 });
  });

  test("USERBAR-02: the Mac's load is its own mark, named as the Mac's", async ({ page }) => {
    const card = await stage(page, []);
    const mark = card.getByTestId("connection-status");
    await expect(mark).toHaveAttribute("role", "img");
    await expect(mark).toHaveAttribute("aria-label", /Carico del Mac/, { timeout: 20_000 });
    await expect(mark.locator("svg")).toHaveCount(1);
  });

  test("USERBAR-03: no «Sistema» row in the column; the menu has it, it opens the page, and the badge counts the problems", async ({ page }) => {
    const card = await stage(page, PROBLEMS);
    await expect(page.getByTestId("sidebar-system")).toHaveCount(0);

    const badge = card.getByTestId("identity-system-problems");
    await expect(badge).toHaveText("2", { timeout: 20_000 });
    await expect(badge).toHaveAttribute("data-severity", "error");
    await expect(badge).toHaveAttribute("aria-label", "2 problemi da sistemare: apri Sistema dal menu");

    await card.click();
    const menu = page.getByTestId("profile-menu");
    await expect(menu).toBeVisible({ timeout: 10_000 });
    const entry = menu.getByTestId("menu-system-page");
    await expect(entry).toContainText("Sistema");
    await expect(entry.getByTestId("menu-system-page-count")).toHaveText("2 da sistemare");
    // ONE «Sistema»: the level beside it says what it holds.
    await expect(menu.getByTestId("menu-system-status")).toContainText("Attività");
    await expect(menu.getByText("Sistema", { exact: true })).toHaveCount(1);

    await entry.click();
    await expect(page.getByTestId("system-pane")).toBeVisible({ timeout: 15_000 });
    await expect(menu).toHaveCount(0);
  });

  test("USERBAR-06: the badge sits off the face's corner, initials and name whole", async ({ page }) => {
    const card = await stage(page, PROBLEMS);
    await expect(card.getByTestId("identity-system-problems")).toHaveText("2", { timeout: 20_000 });
    const geometry = await card.evaluate((el) => {
      const rect = (r: DOMRect) => ({ l: r.left, r: r.right, t: r.top, b: r.bottom, w: r.width, h: r.height });
      const textRect = (host: Element) => {
        const range = document.createRange();
        range.selectNodeContents(host);
        return rect(range.getBoundingClientRect());
      };
      const glyph = el.querySelector('[data-testid="identity-glyph"]')!;
      const initials = Array.from(glyph.querySelectorAll("span")).find((n) => !n.closest('[data-testid="identity-system-problems"]') && n.textContent)!;
      // THE INK of the initials, not their line box: the box of a 9px «UL»
      // fills the whole 14px disc, the letters do not. Measured with the
      // canvas at the span's own font, centred as the flex centres them.
      const inkOf = (host: Element) => {
        const cs = getComputedStyle(host);
        const ctx = document.createElement("canvas").getContext("2d")!;
        ctx.font = `${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`;
        const m = ctx.measureText(host.textContent ?? "");
        const box = host.getBoundingClientRect();
        const w = m.actualBoundingBoxLeft + m.actualBoundingBoxRight;
        const h = m.actualBoundingBoxAscent + m.actualBoundingBoxDescent;
        const cx = box.left + box.width / 2;
        const cy = box.top + box.height / 2;
        return { l: cx - w / 2, r: cx + w / 2, t: cy - h / 2, b: cy + h / 2, w, h };
      };
      const badge = el.querySelector('[data-testid="identity-system-problems"]')!;
      // The badge's 1px ring paints outside its box: it counts as the badge.
      const ring = 1;
      return {
        initials: inkOf(initials),
        name: textRect(el.querySelector('[data-testid="identity-name"]')!),
        badge: rect(badge.getBoundingClientRect()),
        ring,
        digitPx: parseFloat(getComputedStyle(badge).fontSize),
      };
    });
    const apart = (a: typeof geometry.badge, b: typeof geometry.badge, pad: number) =>
      a.r + pad <= b.l || b.r + pad <= a.l || a.b + pad <= b.t || b.b + pad <= a.t;
    expect(geometry.badge.w, `badge ${geometry.badge.w}px wide`).toBeLessThanOrEqual(15);
    expect(geometry.badge.h, `badge ${geometry.badge.h}px high`).toBeLessThanOrEqual(15);
    expect(geometry.digitPx).toBeGreaterThanOrEqual(9);
    expect(geometry.digitPx).toBeLessThanOrEqual(10);
    expect(apart(geometry.badge, geometry.initials, geometry.ring), `badge ${JSON.stringify(geometry.badge)} over the initials ${JSON.stringify(geometry.initials)}`).toBe(true);
    expect(apart(geometry.badge, geometry.name, geometry.ring), `badge ${JSON.stringify(geometry.badge)} over the name ${JSON.stringify(geometry.name)}`).toBe(true);
  });

  test("USERBAR-07: the menu keeps the version in sight, rows on one line and on one column, at 248, 256 and 400", async ({ page }) => {
    await stage(page, PROBLEMS);
    for (const width of [248, 256, 400]) {
      const column = await setSidebarWidth(page, width);
      expect(column).toBe(width);
      // The frame-rate curve steps aside only at the narrowest card; the unit stays.
      const fps = page.getByTestId("identity-me-profile").getByTestId("figure-fps");
      await expect(fps).toContainText("fps", { timeout: 20_000 });
      await expect(fps.getByTestId("figure-fps-sparkline")).toBeVisible({ visible: width > 248 });
      // And from the 256 column the first name is whole beside all of it, the
      // problem badge included (it was «U…» on 18/12).
      if (width >= 256) {
        const name = page.getByTestId("identity-me-profile").getByTestId("identity-name");
        const cut = await name.evaluate((n) => n.scrollWidth - n.clientWidth);
        expect(cut, `at ${width}: the first name is cut by ${cut}px`).toBeLessThanOrEqual(0);
      }
      await page.getByTestId("identity-me-profile").click();
      const menu = page.getByTestId("profile-menu");
      await expect(menu).toBeVisible({ timeout: 10_000 });
      await expect(menu.getByTestId("menu-system-status")).toBeVisible({ timeout: 10_000 });
      const m = await menu.evaluate((panel) => {
        const box = (id: string) => panel.querySelector(`[data-testid="${id}"]`)?.getBoundingClientRect() ?? null;
        const labelLeft = (id: string) => {
          const row = panel.querySelector(`[data-testid="${id}"]`);
          const label = row && Array.from(row.querySelectorAll("span")).find((n) => n.children.length === 0 && (n.textContent ?? "").trim().length > 2);
          return label ? Math.round(label.getBoundingClientRect().left) : null;
        };
        const ids = ["menu-system-page", "topics-menu-agent-tools", "menu-support", "open-first-run-settings", "profile-menu-friends", "topics-menu-appearance", "menu-system-status", "menu-version"];
        return {
          panel: panel.getBoundingClientRect().bottom,
          status: box("menu-system-status")!.height,
          page: box("menu-system-page")!.height,
          version: box("menu-version"),
          lefts: Object.fromEntries(ids.map((id) => [id, labelLeft(id)])),
        };
      });
      // ONE LINE: the Activity row is as tall as the plain row above it.
      expect(Math.abs(m.status - m.page), `at ${width}: Attività ${m.status}px, Sistema ${m.page}px`).toBeLessThanOrEqual(1);
      // THE VERSION IS IN SIGHT, inside the panel, without scrolling.
      expect(m.version, `at ${width}: no version row`).not.toBeNull();
      expect(m.version!.bottom, `at ${width}: version ends at ${m.version!.bottom}, panel at ${m.panel}`).toBeLessThanOrEqual(m.panel + 0.5);
      await expect(menu.getByTestId("menu-version")).toBeInViewport();
      // ONE COLUMN for every label.
      const lefts = Object.values(m.lefts);
      expect(lefts.every((l) => l !== null), `at ${width}: ${JSON.stringify(m.lefts)}`).toBe(true);
      expect(Math.max(...(lefts as number[])) - Math.min(...(lefts as number[])), `at ${width}: label columns ${JSON.stringify(m.lefts)}`).toBeLessThanOrEqual(1);
      await page.keyboard.press("Escape");
      await expect(menu).toHaveCount(0);
    }
  });

  test("USERBAR-04: no problems, no badge", async ({ page }) => {
    const card = await stage(page, []);
    await expect(card.getByTestId("figure-memory")).toBeVisible({ timeout: 20_000 });
    await expect(card.getByTestId("identity-system-problems")).toHaveCount(0);
  });

  test("USERBAR-05: a right click on the card opens its menu, not the browser's", async ({ page }) => {
    const card = await stage(page, []);
    await card.click({ button: "right" });
    await expect(page.getByTestId("profile-menu")).toBeVisible({ timeout: 10_000 });
  });
});

/* ── Delivery shots, only when asked for ─────────────────────────────────── */

const SHOTS_DIR = process.env.USER_BAR_SHOTS_DIR;

/** The page is still: every running animation (a menu opening, a sheet sliding) has finished, then two frames painted. */
async function settled(page: Page) {
  await page.evaluate(async () => {
    // An endless animation (a spinner, a pulsing dot) never finishes: only the finite ones are waited for.
    const finite = document.getAnimations().filter((a) => a.effect?.getComputedTiming().iterations !== Infinity);
    await Promise.all(finite.map((a) => a.finished.catch(() => {})));
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  });
}

for (const scheme of ["light", "dark"] as const) {
  test.describe(`shots ${scheme}`, () => {
    test.skip(!SHOTS_DIR, "USER_BAR_SHOTS_DIR not set");
    test.use({ colorScheme: scheme });

    test(`USERBAR-SHOT 1440 ${scheme}`, async ({ page }) => {
      await page.setViewportSize({ width: 1440, height: 900 });
      const card = await stage(page, PROBLEMS);
      mkdirSync(SHOTS_DIR!, { recursive: true });
      // Settled: the figures and at least one frame-rate sample landed (the
      // old bundle has neither chip, so it waits on the numbers alone).
      await expect(card.getByTestId("metrics-total")).toContainText("%", { timeout: 20_000 });
      // The old bundle has no frame-rate chip: wait for it only where it exists.
      await card.getByTestId("figure-fps").waitFor({ state: "visible", timeout: 10_000 }).catch(() => {});
      await settled(page);
      await page.mouse.move(900, 500);
      const column = page.locator('[aria-label="Topics sidebar"]');
      const box = (await column.boundingBox())!;
      const footTop = Math.max(0, box.y + box.height - 160);
      await page.screenshot({ path: join(SHOTS_DIR!, `foot-1440-${scheme}.png`), clip: { x: box.x, y: footTop, width: box.width, height: box.y + box.height - footTop } });
      await card.click();
      const menu = page.getByTestId("profile-menu");
      await expect(menu).toBeVisible({ timeout: 10_000 });
      await settled(page);
      const m = (await menu.boundingBox())!;
      const top = Math.min(m.y, footTop) - 8;
      await page.screenshot({ path: join(SHOTS_DIR!, `menu-1440-${scheme}.png`), clip: { x: 0, y: Math.max(0, top), width: Math.max(m.x + m.width, box.width) + 16, height: 900 - Math.max(0, top) } });
      // And scrolled to its end: the rows under the fold of the body, with the
      // pinned version still under them.
      await menu.locator(".overflow-y-auto").first().evaluate((el) => { el.scrollTop = el.scrollHeight; });
      await settled(page);
      await page.screenshot({ path: join(SHOTS_DIR!, `menu-1440-${scheme}-end.png`), clip: { x: 0, y: Math.max(0, top), width: Math.max(m.x + m.width, box.width) + 16, height: 900 - Math.max(0, top) } });
    });

    test(`USERBAR-SHOT 375 ${scheme}`, async ({ page }) => {
      await page.setViewportSize({ width: 375, height: 812 });
      await withMachineNumbers(page);
      await stubIdentity(page, populated());
      await page.route("**/api/system/agents-health*", (r) => r.fulfill(json({ problems: PROBLEMS, count: 2, types: [] })));
      await page.goto("/");
      mkdirSync(SHOTS_DIR!, { recursive: true });
      await page.getByTestId("mobile-chrome-bar").waitFor({ timeout: 20_000 });
      await settled(page);
      await page.screenshot({ path: join(SHOTS_DIR!, `foot-375-${scheme}.png`) });
      const tools = await openPhoneHomeTools(page);
      await tools.getByTestId("sidebar-topics-menu").click();
      await expect(page.getByTestId("sidebar-system-menu")).toBeVisible({ timeout: 10_000 });
      await settled(page);
      await page.screenshot({ path: join(SHOTS_DIR!, `menu-375-${scheme}.png`) });
    });
  });
}
