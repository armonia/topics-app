/** @covers TABSHEET-01 */
import { expect, test } from 'bun:test';
import { pagesOfTab } from './browserPaneUrl';

test('the pages a tab has been on leave out where it is and the browser\'s error page', () => {
  const shop = 'https://shop.test/list', orders = 'https://shop.test/orders';
  expect(pagesOfTab([orders, 'chrome-error://chromewebdata/', 'about:blank', shop], shop)).toEqual([orders]);
});
