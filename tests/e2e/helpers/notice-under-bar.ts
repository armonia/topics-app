/** Where a notice at the top of a pane is, against the bar drawn over that pane. */
import type { Page } from "@playwright/test";

export interface NoticePlace {
  /** From the foot of the lowest bar over the notice to its first pixel: below zero it is behind the bar. */
  gap: number;
  top: number;
  bottom: number;
}

export const noticeUnderBar = (page: Page, testId: string): Promise<NoticePlace> => page.evaluate((id) => {
  const shown = (el: Element) => { const r = el.getBoundingClientRect(); return r.width > 1 && r.height > 1 && getComputedStyle(el).visibility !== "hidden"; };
  const notice = Array.from(document.querySelectorAll(`[data-testid="${id}"]`)).find(shown)!.getBoundingClientRect();
  const barEnds = Array.from(document.querySelectorAll(".pane-chrome-bar")).filter(shown).map((el) => el.getBoundingClientRect())
    .filter((b) => b.left < notice.right - 1 && b.right > notice.left + 1 && b.top < notice.bottom).map((b) => b.bottom);
  if (!barEnds.length) throw new Error("no bar over the notice: the scene is not the one this asks about");
  return { gap: Math.round((notice.top - Math.max(...barEnds)) * 10) / 10, top: notice.top, bottom: notice.bottom };
}, testId);
