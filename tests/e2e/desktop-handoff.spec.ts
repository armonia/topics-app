// @covers OSLINK-02
/**
 * A permalink opened from outside in a Mac browser. The server's answer is
 * stubbed (CI has no desktop app); what is real is the page: what it asks,
 * and what it shows for each of the two answers.
 */
import { type BrowserContext, expect, type Page, test } from '@playwright/test';
import { hermetic } from './fixtures/hermetic';

hermetic(test);

test.use({
  userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Safari/537.36',
});

const TAB_LINK = '/tab/panel/board';
const ENDPOINT = '**/api/tabs/open-in-app';
const SIDEBAR = '[aria-label="Topics sidebar"]';

/**
 * What another program does: a NEW tab whose first page is the link. `page.goto`
 * is not that, it navigates a tab that already holds about:blank in its history.
 */
async function openFromOutside(context: BrowserContext, blank: Page, baseURL: string | undefined): Promise<Page> {
  const opened = context.waitForEvent('page');
  await blank.evaluate((url) => { window.open(url, '_blank', 'noopener'); }, new URL(TAB_LINK, baseURL).href);
  return opened;
}

test('app running: the link goes to the app and the app shell never loads here', async ({ context, page, baseURL }) => {
  const asked: unknown[] = [];
  await context.route(ENDPOINT, (route) => {
    asked.push(route.request().postDataJSON());
    return route.fulfill({ json: { opened: true } });
  });
  // Keep the tab alive to look at it: in real use it closes itself.
  await context.addInitScript(() => { window.close = () => { (window as unknown as { closed_: boolean }).closed_ = true; }; });
  const tab = await openFromOutside(context, page, baseURL);
  await expect(tab.getByTestId('desktop-handoff')).toBeVisible();
  await expect(tab.locator(SIDEBAR)).toHaveCount(0);
  expect(asked).toEqual([{ path: TAB_LINK }]);
  expect(await tab.evaluate(() => (window as unknown as { closed_?: boolean }).closed_)).toBe(true);
  // The design-system gate (D20) asks for the screen at the four widths. PNG: the
  // artifact of a pull request (`e2e-screens`) carries no other image format.
  for (const width of [375, 768, 1440, 3440]) {
    await tab.setViewportSize({ width, height: 900 });
    await tab.screenshot({ path: `test-results/visual-proof/desktop-handoff-${width}.png` });
  }
});

test('app closed: the same page opens in the browser, and a reload does not ask again', async ({ context, page, baseURL }) => {
  let asked = 0;
  context.on('request', (request) => { if (request.url().endsWith('/api/tabs/open-in-app')) asked += 1; });
  // Not stubbed: the real server, with no desktop app connected to it.
  const answer = context.waitForEvent('response', (response) => response.url().endsWith('/api/tabs/open-in-app'));
  const tab = await openFromOutside(context, page, baseURL);
  expect(await (await answer).json()).toEqual({ opened: false });
  await expect(tab.locator(SIDEBAR)).toBeVisible({ timeout: 15_000 });
  await expect(tab.getByTestId('desktop-handoff')).toHaveCount(0);
  await tab.reload();
  await expect(tab.locator(SIDEBAR)).toBeVisible({ timeout: 15_000 });
  expect(asked).toBe(1);
});

test('a tab with a past never asks: the person is already using the browser', async ({ context, page }) => {
  let asked = 0;
  await context.route(ENDPOINT, (route) => { asked += 1; return route.fulfill({ json: { opened: true } }); });
  await page.goto(TAB_LINK);
  await expect(page.locator(SIDEBAR)).toBeVisible({ timeout: 15_000 });
  expect(asked).toBe(0);
});
