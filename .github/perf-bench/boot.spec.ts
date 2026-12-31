// TEMPORARY: copied into tests/e2e by the bench workflow. Breaks down page load -> sidebar.
import { appendFileSync } from "node:fs";
import { test } from "@playwright/test";
import { goToApp } from "./helpers";

for (let i = 0; i < 5; i++) {
  test(`boot breakdown ${i}`, async ({ page, browserName }) => {
    await page.addInitScript(() => {
      const w = window as unknown as { __boot: { long: number; sidebar?: number } };
      w.__boot = { long: 0 };
      try {
        new PerformanceObserver((l) => { for (const e of l.getEntries()) w.__boot.long += e.duration; })
          .observe({ type: "longtask", buffered: true });
      } catch { /* WebKit has no long tasks */ }
      const seen = new MutationObserver(() => {
        if (!document.querySelector('[aria-label="Topics sidebar"]')) return;
        w.__boot.sidebar = performance.now();
        seen.disconnect();
      });
      seen.observe(document, { childList: true, subtree: true });
    });
    const read = () => page.evaluate(() => {
      const w = window as unknown as { __boot: { long: number; sidebar?: number } };
      const nav = performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming;
      const res = performance.getEntriesByType("resource") as PerformanceResourceTiming[];
      const sidebar = w.__boot.sidebar ?? performance.now();
      const before = res.filter((r) => r.startTime < sidebar);
      const group = (match: (r: PerformanceResourceTiming) => boolean) => {
        const list = before.filter(match);
        return {
          n: list.length,
          kB: Math.round(list.reduce((a, r) => a + r.decodedBodySize, 0) / 1024),
          end: Math.round(Math.max(0, ...list.map((r) => r.responseEnd))),
        };
      };
      return {
        html: Math.round(nav.responseEnd),
        domContentLoaded: Math.round(nav.domContentLoadedEventEnd),
        firstPaint: Math.round(performance.getEntriesByType("paint")[0]?.startTime ?? -1),
        gate: Math.round(performance.getEntriesByName("topics:first-frame-gate")[0]?.duration ?? -1),
        sidebar: Math.round(sidebar),
        longTasks: Math.round(w.__boot.long),
        scripts: group((r) => /\.js(\?|$)/.test(r.name)),
        styles: group((r) => /\.css(\?|$)/.test(r.name)),
        api: group((r) => r.name.includes("/api/")),
      };
    });
    // Where the main thread's time goes (CDP, Chromium only).
    const cdp = browserName === "chromium" ? await page.context().newCDPSession(page) : null;
    await cdp?.send("Performance.enable");
    const t0 = Date.now();
    await goToApp(page);
    const coldWall = Date.now() - t0;
    const cold = await read();
    if (cdp) {
      const { metrics } = await cdp.send("Performance.getMetrics");
      const ms = (name: string) => Math.round((metrics.find((m) => m.name === name)?.value ?? 0) * 1000);
      Object.assign(cold, {
        cpu: { task: ms("TaskDuration"), script: ms("ScriptDuration"), layout: ms("LayoutDuration"), style: ms("RecalcStyleDuration") },
      });
    }
    if (i === 0) {
      const list = await page.evaluate(() =>
        (performance.getEntriesByType("resource") as PerformanceResourceTiming[]).map(
          (r) => `${Math.round(r.startTime)}-${Math.round(r.responseEnd)} ${Math.round(r.decodedBodySize / 1024)}kB ${r.name.replace(location.origin, "")}`,
        ),
      );
      console.log(`RESOURCES ${browserName}\n${list.join("\n")}`);
    }
    // Same context, HTTP cache warm: what somebody who already used the app pays.
    await page.reload();
    await page.locator('[aria-label="Topics sidebar"]').waitFor();
    const warm = await read();
    appendFileSync(process.env.BOOT_FILE as string, JSON.stringify({ browserName, i, coldWall, cold, warm }) + "\n");
  });
}
