/**
 * THE SYSTEM NOTICES OF THE COLUMN: one line (`system-notice`), and the box a
 * press on it opens (`system-notice-panel`), where every notice explains itself
 * and keeps its commands. The words of the first notice on the line carry that
 * notice's own test id.
 */
import { expect, type Locator, type Page } from "@playwright/test";

export const noticeBar = (page: Page): Locator => page.getByTestId("system-notice");
export const noticePanel = (page: Page): Locator => page.getByTestId("system-notice-panel");
/** One notice inside the open box (`NoticeId` in client/src/state/notices.ts). */
export const noticeDetail = (page: Page, id: string): Locator => noticePanel(page).locator(`[data-notice-detail="${id}"]`);

/** Opens the box from the line, if it is not open yet. */
export async function openNotices(page: Page): Promise<Locator> {
  const bar = noticeBar(page);
  await expect(bar).toBeVisible();
  if ((await bar.getAttribute("aria-expanded")) !== "true") await bar.click();
  await expect(noticePanel(page)).toBeVisible();
  return noticePanel(page);
}
