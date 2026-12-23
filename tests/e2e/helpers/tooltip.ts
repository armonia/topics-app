import { expect, type Locator } from "@playwright/test";

/**
 * The tooltip text of an element, read correctly WHILE THE MOUSE IS ON IT.
 *
 * `TooltipDelegate` (client/src/components/Shared/TooltipDelegate.tsx) exists so
 * the OS tooltip never fires next to the app's own. The way it does that is to
 * move `title` onto `data-tip` on `mouseover` and put it back on `mouseout`, and
 * `tooltip-app.spec.ts` asserts exactly that contract. Playwright leaves the
 * pointer where it is after `hover()`, so any test that hovers and then reads
 * `getAttribute("title")` reads an attribute the app has deliberately removed:
 * it polls an empty string until it times out, and the failure looks like the
 * feature is broken rather than like the test is reading the wrong place.
 *
 * `data-tip` and not the visible `[data-testid="app-tooltip"]`, on purpose: the
 * delegate freezes the RENDERED text at open time (a tooltip that rewrites
 * itself under a reader is worse than one that is half a second stale), while it
 * keeps `data-tip` in sync through a MutationObserver. So a test waiting for a
 * value that arrives late - a fleet sample, a measurement - has to look at
 * `data-tip`. Use the visible node instead when what you are testing is what the
 * person sees on screen.
 */
export async function tooltipText(el: Locator): Promise<string> {
  return await el.evaluate(
    (n) => (n as HTMLElement).getAttribute("data-tip") ?? (n as HTMLElement).getAttribute("title") ?? "",
  );
}

/** The controls a hint must not sit on. No product selector here: it holds for any page. */
const CONTROLS =
  'button, a[href], input, textarea, select, [role="button"], [role="treeitem"], [role="tab"], [role="option"], [role^="menuitem"]';

/** The hint on screen covers neither its element nor a control beside it, stays in the window and lets the mouse through. */
export async function expectNoCoveringTooltip(owner: Locator): Promise<void> {
  await expect(owner.page().getByRole("tooltip")).toBeVisible();
  const covered = await owner.evaluate((el, controls) => {
    const node = document.querySelector('[role="tooltip"]')!;
    const t = node.getBoundingClientRect();
    const meets = (b: DOMRect) => b.width > 0 && t.left < b.right - 1 && t.right > b.left + 1 && t.top < b.bottom - 1 && t.bottom > b.top + 1;
    const found: string[] = [];
    if (meets(el.getBoundingClientRect())) found.push("its own element");
    if (t.left < 0 || t.top < 0 || t.right > innerWidth || t.bottom > innerHeight) found.push("the edge of the window");
    if (getComputedStyle(node).pointerEvents !== "none") found.push("the mouse");
    if (t.width > 281) found.push(`${t.width}px of the page`);
    for (const c of document.querySelectorAll(controls)) {
      const box = c.getBoundingClientRect();
      if (c === el || c.contains(el) || el.contains(c) || !meets(box)) continue;
      // A control scrolled out or under something else is not covered by the hint.
      const hit = document.elementFromPoint(Math.max(t.left, box.left) + 1, Math.max(t.top, box.top) + 1);
      if (c.contains(hit)) found.push(c.getAttribute("aria-label") ?? c.textContent?.trim().slice(0, 40) ?? c.tagName);
    }
    return found;
  }, CONTROLS);
  expect(covered, "the hint covers").toEqual([]);
}

/**
 * Resting on `over` makes the whole text of `line` readable: the line slides to
 * its end without changing size and with no hint next to it, or, when it cannot
 * move (`moves: false`), a hint carries its words.
 */
export async function expectReadableWhenTruncated(line: Locator, { over = line, moves = true } = {}): Promise<void> {
  const tip = line.page().getByRole("tooltip");
  const state = () => line.evaluate((el) => {
    const box = el.getBoundingClientRect();
    return { box: [box.x, box.y, box.width, box.height], hidden: el.scrollWidth - el.clientWidth, at: Math.abs(el.scrollLeft) };
  });
  const text = (await line.textContent())!.trim();
  await over.hover();
  if (!moves) {
    await expect(tip).toContainText(text);
    expect((await state()).at, "the line stays where it is").toBe(0);
    return;
  }
  await expect.poll(async () => (await state()).at, { message: "the line never moved" }).toBeGreaterThan(0);
  await expect(tip, "one thing at a time").toHaveCount(0);
  const start = await state();
  await expect
    .poll(async () => { const s = await state(); return s.hidden - s.at; }, { message: "the line never reached its end", timeout: 30_000 })
    .toBeLessThanOrEqual(1);
  expect((await state()).box, "the line keeps its place and size").toEqual(start.box);
}
