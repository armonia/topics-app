import type { Page } from "@playwright/test";

/**
 * The live topics the next load would paint: the full copy with its delta on
 * top. The writer waits a minute, so the page is told it is leaving first,
 * which is what flushes it.
 */
export function cachedLiveTopics(page: Page): Promise<string> {
  return page.evaluate(() => {
    window.dispatchEvent(new Event("pagehide"));
    const map = JSON.parse(localStorage.getItem("topics-cache") ?? "{}") as Record<string, unknown>;
    const delta = JSON.parse(localStorage.getItem("topics-cache-delta") ?? "{}") as { set?: Record<string, unknown>; gone?: string[] };
    Object.assign(map, delta.set);
    for (const id of delta.gone ?? []) delete map[id];
    return JSON.stringify(map);
  });
}
