import type { Page } from "@playwright/test";

type Point = [number, number];

/**
 * A finger on the glass: down on the first point, through the others, up on the last.
 *
 * On Chromium it is a real one (`Input.dispatchTouchEvent`): the browser scrolls,
 * cancels and clicks as it would, so a gesture the app fails to claim is lost here
 * too. WebKit has no such door, there the pointer events are made in the page and
 * prove the drag alone, not who wins it.
 *
 * `during` runs with the finger still down, on the last point; `halfway`, in the
 * middle of the way.
 */
export async function drawFinger(page: Page, points: Point[], { steps = 12, during, halfway }: { steps?: number; during?: () => Promise<void>; halfway?: () => Promise<unknown> } = {}): Promise<void> {
  const path: Point[] = [points[0]];
  for (let i = 1; i < points.length; i++) {
    const [[fx, fy], [tx, ty]] = [points[i - 1], points[i]];
    for (let s = 1; s <= steps; s++) path.push([fx + ((tx - fx) * s) / steps, fy + ((ty - fy) * s) / steps]);
  }
  const [end] = path.slice(-1);
  const mid = Math.floor(path.length / 2);
  if (page.context().browser()?.browserType().name() === "chromium") {
    const cdp = await page.context().newCDPSession(page);
    const send = (type: "touchStart" | "touchMove" | "touchEnd", at?: Point) => cdp.send("Input.dispatchTouchEvent", { type, touchPoints: at ? [{ x: at[0], y: at[1], id: 1 }] : [] });
    await send("touchStart", path[0]);
    for (const [i, at] of path.slice(1).entries()) { if (i === mid) await halfway?.(); await send("touchMove", at); }
    await during?.();
    await send("touchEnd");
    await cdp.detach();
    return;
  }
  const send = (type: string, [x, y]: Point, buttons: number) => page.evaluate(([type, x, y, buttons]) => {
    const target = document.elementFromPoint(x, y) ?? document.body;
    target.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, composed: true, pointerId: 7, pointerType: "touch", isPrimary: true, clientX: x, clientY: y, button: type === "pointermove" ? -1 : 0, buttons }));
  }, [type, x, y, buttons] as const);
  await send("pointerdown", path[0], 1);
  for (const [i, at] of path.slice(1).entries()) { if (i === mid) await halfway?.(); await send("pointermove", at, 1); }
  await during?.();
  await send("pointerup", end, 0);
}
