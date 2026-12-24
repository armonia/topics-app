import { expect, type Locator, type Page } from "@playwright/test";

/**
 * A touch that is really HELD DOWN: Playwright has no "touch and hold"
 * primitive, and `dispatchEvent` with object literals is not enough — React
 * reads `e.touches[0].clientX`, and the touch list wants real `Touch` objects
 * (identifier + target), or the handler gets `undefined` and the gesture never
 * starts. So the events are built inside the page.
 */
async function press(page: Page, selector: string): Promise<void> {
  await page.locator(selector).first().evaluate((el) => {
    const r = el.getBoundingClientRect();
    const at = { identifier: 1, target: el, clientX: r.x + r.width / 2, clientY: r.y + r.height / 2 };
    // Playwright's WebKit has the touch interfaces and refuses to construct
    // them: there a plain event carries the same fields, the ones React reads.
    const send = (type: string, touches: unknown[], changed: unknown[]) => {
      const lists = { touches, targetTouches: touches, changedTouches: changed };
      let event: Event;
      try { event = new TouchEvent(type, { bubbles: true, cancelable: true, ...lists } as TouchEventInit); }
      catch { event = Object.assign(new Event(type, { bubbles: true, cancelable: true }), lists); }
      el.dispatchEvent(event);
    };
    let touch: unknown = at;
    try { touch = new Touch(at); } catch { /* WebKit: the literal above */ }
    (window as unknown as { __held?: () => void }).__held = () => send("touchend", [], [touch]);
    send("touchstart", [touch], [touch]);
  });
}

async function release(page: Page): Promise<void> {
  await page.evaluate(() => {
    (window as unknown as { __held?: () => void }).__held?.();
    delete (window as unknown as { __held?: unknown }).__held;
  });
}

/**
 * Hold, then let go — and WHEN to let go is the whole point.
 *
 * THE FLAKE THIS CLOSES, measured 2026-08-26 on shard 1 of a two-shard run:
 * `board-card-stop.spec.ts` went red on `getByRole("menuitem", {name:"Ferma"})`
 * after exhausting its retries, and passed on its own seconds later. The hold
 * was a flat 750 ms against the app's `LONG_PRESS_MS = 500`
 * (`client/src/hooks/useLongPress.ts:46`) — 250 ms of margin, and BOTH timers
 * live on the same main thread. Under a loaded shard the board's render blocks
 * that thread, the app's 500 ms timer fires LATE, and by then the finger has
 * already lifted: the gesture is cancelled and no menu ever opens. A bigger
 * number would only move the flake further out; the fix is to stop timing it.
 *
 * Pass `until` and the finger stays down until that thing is on screen, which
 * is the condition the gesture is FOR. No `waitForTimeout` — the repo forbids
 * fixed sleeps here (`tests/e2e/CONVENTIONS.md:16`) for exactly this reason.
 *
 * With both, the finger stays down until the thing is there AND `ms` more.
 *
 * Without `until` the old behaviour is kept: a flat hold, fine where the caller
 * has nothing to wait for.
 */
export async function longPress(
  page: Page,
  selector: string,
  opts: { until?: Locator; ms?: number } = {},
): Promise<void> {
  const { until, ms = until ? 0 : 750 } = opts;
  await press(page, selector);
  if (until) await expect(until).toBeVisible();
  if (ms) await page.locator(selector).first().evaluate((_el, hold) => new Promise<void>((r) => setTimeout(r, hold)), ms);
  await release(page);
}
