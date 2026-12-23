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

/** The controls a hint should step around. No product selector here: it holds for any page. */
const CONTROLS =
  'button, a[href], input, textarea, select, [role="button"], [role="treeitem"], [role="tab"], [role="option"], [role^="menuitem"]';

/**
 * The hint on screen stands 4 to 8 px from its element (or from the row the
 * element sits in), covers neither, stays in the window and lets the mouse
 * through. `spares` says which controls must stay in sight: all of them where
 * there is a free side, those on the element's own line, where the pointer goes
 * next, or none, for an element laid over others.
 */
export async function expectNoCoveringTooltip(owner: Locator, { spares = "all" }: { spares?: "all" | "line" | "none" } = {}): Promise<void> {
  await expect(owner.page().getByRole("tooltip")).toBeVisible();
  const found = await owner.evaluate((el, { controls, spares }) => {
    const node = document.querySelector('[role="tooltip"]')!;
    const t = node.getBoundingClientRect();
    const own = el.getBoundingClientRect();
    const around = el.parentElement?.closest(controls)?.getBoundingClientRect();
    const row = around && around.height <= 48 && around.height >= own.height ? around : own;
    const meets = (b: DOMRect) => b.width > 0 && t.left < b.right - 1 && t.right > b.left + 1 && t.top < b.bottom - 1 && t.bottom > b.top + 1;
    const away = (b: DOMRect) => Math.hypot(Math.max(0, t.left - b.right, b.left - t.right), Math.max(0, t.top - b.bottom, b.top - t.bottom));
    const out: string[] = [];
    if (meets(own)) out.push("covers its own element");
    if (meets(row)) out.push("covers the row under the pointer");
    // The entrance scales the box by a hair: a pixel of slack below, none above.
    const distance = Math.min(away(own), away(row));
    if (distance < 3.5 || distance > 8) out.push(`stands ${distance.toFixed(1)}px away`);
    if (t.left < 0 || t.top < 0 || t.right > innerWidth || t.bottom > innerHeight) out.push("leaves the window");
    if (getComputedStyle(node).pointerEvents !== "none") out.push("takes the mouse");
    if (t.width > 281) out.push(`is ${t.width}px wide`);
    for (const c of spares === "none" ? [] : document.querySelectorAll(controls)) {
      const box = c.getBoundingClientRect();
      if (c === el || c.contains(el) || el.contains(c) || !meets(box)) continue;
      const middle = (box.top + box.bottom) / 2;
      if (spares === "line" && (middle < own.top || middle > own.bottom)) continue;
      // A control scrolled out or under something else is not covered by the hint.
      const hit = document.elementFromPoint(Math.max(t.left, box.left) + 1, Math.max(t.top, box.top) + 1);
      if (c.contains(hit)) out.push(`covers ${c.getAttribute("aria-label") ?? c.textContent?.trim().slice(0, 40) ?? c.tagName}`);
    }
    return out;
  }, { controls: CONTROLS, spares });
  expect(found, "the hint").toEqual([]);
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
