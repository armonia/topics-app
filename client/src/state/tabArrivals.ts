/**
 * A tab that is becoming a chat or a terminal has to become it in ONE step
 * (NEWTAB-ARC-05). The server announces what it just created to every window,
 * this one included, and the announcement can beat the answer to the request:
 * the column then drew the new row beside the tab it was about to replace.
 *
 * While a hold is open what the server announces waits; it is applied, in
 * order, in the same tick the tab is swapped, so React commits both together.
 */
const HOLD_MAX_MS = 10_000;

let holds = 0;
const waiting: (() => void)[] = [];

/** Opens a hold; the returned function closes it, once. A request that never
 *  ends must not freeze the lists: the hold expires by itself. */
export function holdArrivals(): () => void {
  holds += 1;
  let open = true;
  const release = () => {
    if (!open) return;
    open = false;
    clearTimeout(expiry);
    holds -= 1;
    if (holds === 0) for (const apply of waiting.splice(0)) apply();
  };
  const expiry = setTimeout(release, HOLD_MAX_MS);
  return release;
}

/** Applies an announcement now, or when the last hold closes. */
export function whenArrivalsOpen(apply: () => void): void {
  if (holds > 0) waiting.push(apply);
  else apply();
}
