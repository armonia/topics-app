// @covers OSLINK-02
/**
 * A permalink opened from outside in a Mac browser. The server's answer is
 * stubbed (CI has no desktop app); what is real is the page: what it asks,
 * and what it shows for each of the two answers.
 */
import { expect, test } from '@playwright/test';

test.use({
  userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Safari/537.36',
});

const TAB_LINK = '/tab/panel/board';
const ENDPOINT = '**/api/tabs/open-in-app';

test('app running: the link goes to the app and the app shell never loads here', async ({ page }) => {
  const asked: unknown[] = [];
  await page.route(ENDPOINT, (route) => {
    asked.push(route.request().postDataJSON());
    return route.fulfill({ json: { opened: true } });
  });
  // Keep the tab alive to look at it: in real use it closes itself.
  await page.addInitScript(() => { window.close = () => { (window as unknown as { closed_: boolean }).closed_ = true; }; });
  await page.goto(TAB_LINK);
  await expect(page.getByTestId('desktop-handoff')).toBeVisible();
  expect(asked).toEqual([{ path: TAB_LINK }]);
  expect(await page.evaluate(() => (window as unknown as { closed_?: boolean }).closed_)).toBe(true);
  // The design-system gate (D20) asks for the screen at the four widths.
  for (const width of [375, 768, 1440, 3440]) {
    await page.setViewportSize({ width, height: 900 });
    await page.screenshot({ path: `test-results/visual-proof/desktop-handoff-${width}.jpg`, type: 'jpeg', quality: 70 });
  }
});

test('app closed: the same page opens in the browser', async ({ page }) => {
  // Not stubbed: the real server, with no desktop app connected to it.
  const answer = page.waitForResponse(ENDPOINT);
  await page.goto(TAB_LINK);
  expect(await (await answer).json()).toEqual({ opened: false });
  await expect(page.locator('[aria-label="Topics sidebar"]')).toBeVisible({ timeout: 15_000 });
  await expect(page.getByTestId('desktop-handoff')).toHaveCount(0);
});
