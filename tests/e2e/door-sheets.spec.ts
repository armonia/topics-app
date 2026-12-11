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

hermetic(test);

/** iPhone 16 Pro and iPhone SE-class widths, with the 16 Pro's safe area. */
const SIZES = [
  { width: 402, height: 874 },
  { width: 375, height: 812 },
] as const;
const SAT = 62;
const SAB = 34;
/** A 16 Pro's glass corner, declared as a native shell would. */
const DISPLAY_RADIUS = 55;
const INSET = 6;
const MIN_TARGET = 44;

type Door = "search" | "waiting" | "new";
const DOORS: Door[] = ["search", "waiting", "new"];

let topicId: string | null = null;

test.beforeAll(async ({ request }) => {
  const topic = await createTopic(request, "Piano della settimana");
  topicId = topic.id;
  await resetPaneStore(request, [topic.id]);
});

test.afterAll(async ({ request }) => {
  await resetPaneStore(request, []);
  if (topicId) await deleteTopic(request, topicId);
});

async function openApp(page: Page, size: { width: number; height: number }): Promise<void> {
  await page.setViewportSize(size);
  await page.goto(E2E_BASE);
  await expect(page.locator('[data-testid="mobile-chrome-bar"]')).toBeVisible();
  await page.evaluate(({ sat, sab, r }) => {
    const root = document.documentElement.style;
    root.setProperty("--sat", `${sat}px`);
    root.setProperty("--sab", `${sab}px`);
    root.setProperty("--screen-corner-radius", `${r}`);
    window.dispatchEvent(new Event("resize"));
  }, { sat: SAT, sab: SAB, r: DISPLAY_RADIUS });
  // Two frames: the resize listeners re-measure and commit.
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
}

/** The sheet each door opens. Waiting is opened by its event: with a queue the
 *  door steps to the next chat instead (⌘J), and the sheet is what we measure. */
async function openDoor(page: Page, door: Door): Promise<string> {
  if (door === "search") {
    await page.locator('[data-testid="mobile-chrome-search"]').click();
    // On main (capture-only «before») the palette was a page with no sheet id.
    return process.env.DOOR_SHOTS_ONLY ? '[data-testid="command-palette"]' : '[data-testid="command-palette-sheet"]';
  }
  if (door === "waiting") {
    await page.evaluate(() => window.dispatchEvent(new CustomEvent("topics:open-inbox")));
    return '[data-testid="inbox-panel"]';
  }
  // The pencil: a tap opens a chat, the long press (contextmenu) the menu.
  await page.locator('[data-testid="pane-add-menu-trigger"]').dispatchEvent("contextmenu");
  return '[data-testid="pane-add-menu"]';
}

async function closeDoor(page: Page): Promise<void> {
  await page.keyboard.press("Escape");
  // Gone, exit ghost included: the next door must not be measured over it.
  await expect(page.locator("[data-door-sheet], [data-exit-ghost]")).toHaveCount(0);
}

async function measure(page: Page, sel: string) {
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
      if (Math.round(b.height) < 44 || Math.round(b.width) < 44) {
        small.push(`${t.dataset.testid ?? t.getAttribute("aria-label") ?? (t.textContent || "").trim().slice(0, 24)} ${Math.round(b.width)}x${Math.round(b.height)}`);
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
    };
  }, sel);
}

for (const size of SIZES) {
  test(`DOOR-SHEET-01/02/03 at ${size.width}: one sheet for every door, targets ≥${MIN_TARGET}`, async ({ page }) => {
    await openApp(page, size);
    const shots = process.env.DOOR_SHOTS;
    const seen: Record<string, NonNullable<Awaited<ReturnType<typeof measure>>>> = {};
    for (const door of DOORS) {
      const sel = await openDoor(page, door);
      await expect(page.locator(sel)).toBeVisible();
      // Measured at rest: the rise animation moves the box until it ends.
      await page.waitForFunction((q) => document.querySelector(q)?.getAnimations().length === 0, sel);
      if (shots) await page.screenshot({ path: `${shots}/${door}-${size.width}.png` });
      const m = await measure(page, sel);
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
    expect(s.y).toBe(SAT + 12);
    expect(s.radii[2]).toBe(DISPLAY_RADIUS - INSET);
    expect(s.header?.h).toBeGreaterThanOrEqual(MIN_TARGET);
    for (const door of DOORS) {
      expect(seen[door].small, `${door}: targets under ${MIN_TARGET}px`).toEqual([]);
    }
  });
}
