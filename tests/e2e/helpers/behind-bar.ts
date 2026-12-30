import type { Page } from "@playwright/test";

/** Scrolls the pane in front and reads what is behind the bar, on the pixels' own order: `elementsFromPoint` honours every clip. */
export async function behindTheBar(page: Page, by: number): Promise<{ scrolled: number; behind: string[]; first: number }> {
  await page.evaluate((top) => {
    const cells = Array.from(document.querySelectorAll('[data-pane-shell][data-pane-visible="1"]'));
    const scrollers = cells.flatMap((c) => Array.from(c.querySelectorAll<HTMLElement>("*")))
      .filter((el) => /auto|scroll/.test(getComputedStyle(el).overflowY) && el.scrollHeight > el.clientHeight + 4 && el.clientHeight > 100);
    scrollers.sort((a, b) => b.clientWidth * b.clientHeight - a.clientWidth * a.clientHeight);
    const el = scrollers[0];
    document.querySelectorAll("[data-e2e-scroller]").forEach((n) => n.removeAttribute("data-e2e-scroller"));
    if (!el) return;
    el.setAttribute("data-e2e-scroller", "");
    el.scrollTop = top;
  }, by);
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
  return page.evaluate(() => {
    const scroller = document.querySelector<HTMLElement>("[data-e2e-scroller]");
    if (!scroller) return { scrolled: -1, behind: [], first: NaN };
    const bar = document.querySelector(".pane-chrome-bar")!.getBoundingClientRect();
    const own = scroller.getBoundingClientRect();
    const found = new Set<string>();
    for (let x = own.left + 12; x < own.right - 12; x += 24) {
      for (const y of [bar.top + 8, bar.top + bar.height / 2, bar.bottom - 8]) {
        for (const el of document.elementsFromPoint(x, y)) {
          if (el === scroller || !scroller.contains(el)) continue;
          if (Array.from(el.childNodes).some((n) => n.nodeType === Node.TEXT_NODE && n.textContent!.trim())) found.add(el.textContent!.trim().slice(0, 40));
        }
      }
    }
    // Text that is the scroller's own (a log): its lines, there is no element to ask.
    for (const n of Array.from(scroller.childNodes)) {
      if (n.nodeType !== Node.TEXT_NODE || !n.textContent!.trim()) continue;
      const range = document.createRange();
      range.selectNodeContents(n);
      if (Array.from(range.getClientRects()).some((r) => r.width > 1 && r.bottom > bar.top + 4 && r.top < bar.bottom - 4)) found.add(n.textContent!.trim().slice(0, 40));
    }
    // The first line of text of the pane, wherever it is.
    const walker = document.createTreeWalker(scroller, NodeFilter.SHOW_TEXT);
    let first = Infinity;
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      if (!n.textContent!.trim() || getComputedStyle(n.parentElement!).visibility === "hidden") continue;
      const range = document.createRange();
      range.selectNodeContents(n);
      const r = range.getBoundingClientRect();
      if (r.width > 1 && r.height > 1) first = Math.min(first, r.top - bar.bottom);
    }
    return { scrolled: scroller.scrollTop, behind: [...found], first };
  });
}
