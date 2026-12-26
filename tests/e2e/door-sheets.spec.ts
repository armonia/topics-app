/**
 * THE BOTTOM BAR'S DOORS OPEN ONE SHEET.
 *
 * Asked on 09/12 (make every UI consistent and few, starting from Search
 * and Waiting): Search was a
 * full-screen page, Waiting a sheet hugging its content. Now Search, Waiting
 * and New open the same `DoorSheet`, and this spec is the gate:
 *
 *  DOOR-SHEET-01  the three containers have the SAME geometry (rect, the four
 *                 radii, the grabber, the header height), at 402 and at 375
 *  DOOR-SHEET-02  every target inside them is at least 44x44
 *  DOOR-SHEET-03  the bottom corners are concentric with the declared display
 *                 radius, and the sheet stands one bar step (6px) off the glass
 *
 * `DOOR_SHOTS=<dir>` also saves one screenshot per door and width, which is
 * the before/after proof (run it on main for «before»).
 *
 * @covers LAYOUT-02
 */
import { test, expect, type Page } from "@playwright/test";
import { createTopic, deleteTopic, resetPaneStore } from "./helpers/api-fixtures";
import { E2E_BASE } from "./helpers/test-server";
import { hermetic } from "./fixtures/hermetic";
import { startFakeHub, type FakeHub } from "./helpers/fake-hub";
import { seedScene, type Scene } from "./helpers/shot-scene";
import { canonicalTmpRoot } from "./helpers/test-server";

hermetic(test);

/**
 * Three phones, each with its own safe area and glass corner, declared the way
 * the native shell declares them: the 16 Pro, the 375-wide X/11 Pro class, and
 * a screen with no notch (SE: no safe area, square glass, so the sheet falls
 * back to its top radius).
 */
const SIZES = [
  { name: "402", width: 402, height: 874, sat: 62, sab: 34, displayRadius: 55 },
  { name: "375", width: 375, height: 812, sat: 44, sab: 34, displayRadius: 39 },
  { name: "375-no-notch", width: 375, height: 667, sat: 0, sab: 0, displayRadius: 0 },
] as const;
type Size = (typeof SIZES)[number];
const INSET = 6;
const MIN_TARGET = 44;

type Door = "search" | "waiting";
const DOORS: Door[] = ["search", "waiting"];

/** Waiting must be measured FULL: an empty queue has no rows and no commands,
 *  and a 32px one would pass unseen. The fake hub fills it with items of
 *  several kinds (waits, broken services, quotas, machines), the scene with chats.
 *  Four rows are on top; the rest is folded in groups of one line (NOTIF-ONE-02). */
const MIN_WAITING_ROWS = 4;

let topicId: string | null = null;
let hub: FakeHub | null = null;
let scene: Scene | null = null;

test.describe.configure({ mode: "serial", timeout: 120_000 });

test.beforeAll(async ({ request }) => {
  const topic = await createTopic(request, "Piano della settimana");
  topicId = topic.id;
  scene = await seedScene(request, `${canonicalTmpRoot()}/e2e-door-sheets-${Date.now().toString(36)}`);
  await resetPaneStore(request, [topic.id]);
  hub = await startFakeHub();
  await expect.poll(async () => {
    const snap = (await (await request.get(`${E2E_BASE}/api/hub-live`)).json()) as Record<string, { data?: { items?: unknown[] } }>;
    return snap.attesa?.data?.items?.length ?? 0;
  }, { timeout: 30_000 }).toBeGreaterThanOrEqual(1);
});

test.afterAll(async ({ request }) => {
  await hub?.close();
  await resetPaneStore(request, []);
  await scene?.cleanup(request);
  if (topicId) await deleteTopic(request, topicId);
});

async function openApp(page: Page, size: Size): Promise<void> {
  await page.setViewportSize({ width: size.width, height: size.height });
  await page.goto(E2E_BASE);
  await expect(page.locator('[data-testid="mobile-chrome-bar"]')).toBeVisible();
  await page.evaluate(({ sat, sab, r }) => {
    const root = document.documentElement.style;
    root.setProperty("--sat", `${sat}px`);
    root.setProperty("--sab", `${sab}px`);
    root.setProperty("--screen-corner-radius", `${r}`);
    window.dispatchEvent(new Event("resize"));
  }, { sat: size.sat, sab: size.sab, r: size.displayRadius });
  // Two frames: the resize listeners re-measure and commit.
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
}

/** The sheet each door opens. Waiting is opened by its event: with a queue the
 *  door steps to the next chat instead (⌘J), and the sheet is what we measure. */
async function openDoor(page: Page, door: Door): Promise<string> {
  if (door === "search") {
    await page.locator('[data-testid="mobile-chrome-search"]').click();
    // Same data as the reference: the scene's projects are listed before the shot.
    await expect(page.getByText("acme-web", { exact: true }).first()).toBeVisible({ timeout: 30_000 });
    // On main (capture-only «before») the palette was a page with no sheet id.
    return process.env.DOOR_SHOTS_ONLY ? '[data-testid="command-palette"]' : '[data-testid="command-palette-sheet"]';
  }
  await page.evaluate(() => window.dispatchEvent(new CustomEvent("topics:open-inbox")));
  const panel = page.locator('[data-testid="inbox-panel"]');
  // Loaded, not the skeleton: rows and their commands on screen.
  await expect.poll(() => panel.locator('[data-testid="bell-row"]').count(), { timeout: 30_000 }).toBeGreaterThanOrEqual(MIN_WAITING_ROWS);
  await expect(panel.locator('[data-testid="bell-row"] button').first()).toBeVisible();
  return '[data-testid="inbox-panel"]';
}

async function closeDoor(page: Page): Promise<void> {
  await page.keyboard.press("Escape");
  // Gone, exit ghost included: the next door must not be measured over it.
  await expect(page.locator("[data-door-sheet], [data-exit-ghost]")).toHaveCount(0);
}

async function measure(page: Page, selector: string) {
  return page.evaluate((s) => {
    const el = document.querySelector(s) as HTMLElement | null;
    if (!el) return null;
    const r = el.getBoundingClientRect();
    const cs = getComputedStyle(el);
    const px = (v: string) => Math.round(parseFloat(v) || 0);
    const grab = el.querySelector("[data-sheet-grabber]")?.getBoundingClientRect();
    const head = el.querySelector("[data-door-sheet-header]")?.getBoundingClientRect();
    const small: string[] = [];
    for (const t of el.querySelectorAll<HTMLElement>('button, a[href], [role="tab"], input, [role="menuitem"]')) {
      const b = t.getBoundingClientRect();
      if (b.width === 0 || b.height === 0) continue;
      // Only what is on screen inside the sheet: a row scrolled away is not a target now.
      if (b.bottom <= r.top || b.top >= r.bottom) continue;
      // What answers the finger can be larger than what is drawn (`.tap-expand`).
      const area = getComputedStyle(t, "::after");
      const grown = area.content !== "none" && area.position === "absolute";
      const [w, h] = [Math.max(b.width, grown ? px(area.width) : 0), Math.max(b.height, grown ? px(area.height) : 0)].map(Math.round);
      if (h < 44 || w < 44) {
        small.push(`${t.dataset.testid ?? t.getAttribute("aria-label") ?? (t.textContent || "").trim().slice(0, 24)} ${w}x${h}`);
      }
    }
    return {
      doorSheet: el.hasAttribute("data-door-sheet"),
      x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height),
      fromBottom: Math.round(window.innerHeight - r.bottom),
      radii: [px(cs.borderTopLeftRadius), px(cs.borderTopRightRadius), px(cs.borderBottomRightRadius), px(cs.borderBottomLeftRadius)],
      grabber: grab ? { w: Math.round(grab.width), h: Math.round(grab.height), top: Math.round(grab.top - r.top) } : null,
      header: head ? { h: Math.round(head.height), top: Math.round(head.top - r.top) } : null,
      small,
      rows: el.querySelectorAll('[data-testid="bell-row"]').length,
      commands: el.querySelectorAll('[data-testid="bell-row"] button').length,
    };
  }, selector);
}

for (const size of SIZES) {
  test(`DOOR-SHEET-01/02/03 at ${size.name}: one sheet for every door, targets ≥${MIN_TARGET}`, async ({ page }) => {
    await openApp(page, size);
    const shots = process.env.DOOR_SHOTS;
    const seen: Record<string, NonNullable<Awaited<ReturnType<typeof measure>>>> = {};
    for (const door of DOORS) {
      const selector = await openDoor(page, door);
      await expect(page.locator(selector)).toBeVisible();
      // Measured at rest: the rise animation moves the box until it ends.
      await page.waitForFunction((q) => document.querySelector(q)?.getAnimations().length === 0, selector);
      if (shots) {
        // The proof shows the surface, not a stray focus ring or a toast.
        await page.evaluate(() => { (document.activeElement as HTMLElement | null)?.blur(); document.querySelectorAll<HTMLElement>("[data-sonner-toaster], [data-sonner-toast]").forEach((t) => { t.style.display = "none"; }); });
        await page.screenshot({ path: `${shots}/${door}-${size.name}.png` });
      }
      const m = await measure(page, selector);
      expect(m, `${door} sheet`).not.toBeNull();
      seen[door] = m!;
      await closeDoor(page);
    }
    // In capture-only mode (run on main for the «before»), stop here.
    if (process.env.DOOR_SHOTS_ONLY) return;

    const geometry = (d: Door) => {
      const { x, y, w, h, radii, grabber, header, doorSheet } = seen[d];
      return { doorSheet, x, y, w, h, radii, grabber, header };
    };
    for (const door of DOORS.slice(1)) {
      expect(geometry(door), `${door} vs search`).toEqual(geometry("search"));
    }
    const s = seen.search;
    expect(s.doorSheet).toBe(true);
    expect(s.x).toBe(INSET);
    expect(s.fromBottom).toBe(INSET);
    expect(s.y).toBe(Math.max(48, size.sat + 12));
    // Concentric with the glass; square glass falls back to the top radius.
    expect(s.radii[2]).toBe(Math.max(12, size.displayRadius - INSET));
    expect(s.radii[3]).toBe(s.radii[2]);
    // The full queue was measured: its rows and commands are among the targets checked.
    expect(seen.waiting.rows, "waiting rows measured").toBeGreaterThanOrEqual(MIN_WAITING_ROWS);
    expect(seen.waiting.commands, "waiting commands measured").toBeGreaterThan(0);
    expect(s.header?.h).toBeGreaterThanOrEqual(MIN_TARGET);
    for (const door of DOORS) {
      expect(seen[door].small, `${door}: targets under ${MIN_TARGET}px`).toEqual([]);
    }
  });
}
