/** @covers LAYOUT-51 */
import { afterEach, expect, test } from 'bun:test';
import { __resetBrowserPaneChrome, getDrivenPanes, publishBrowserPaneChrome, retireBrowserPaneChrome, subscribeDrivenPanes, type BrowserPaneChrome } from './browserPaneChrome';

const chrome = (over: Partial<BrowserPaneChrome> = {}) => ({ url: 'https://example.com/', ...over }) as BrowserPaneChrome;
afterEach(() => { retireBrowserPaneChrome('browser:a'); __resetBrowserPaneChrome(); });

test('the driven pages wake their readers when one starts, changes what it does or ends, and never for a page that only loads', () => {
  let woken = 0;
  const off = subscribeDrivenPanes(() => { woken++; });
  publishBrowserPaneChrome('browser:a', chrome());
  publishBrowserPaneChrome('browser:a', chrome({ loading: true } as Partial<BrowserPaneChrome>));
  expect([woken, getDrivenPanes().size]).toEqual([0, 0]);
  publishBrowserPaneChrome('browser:a', chrome({ agentActive: true, agentAction: 'click' }));
  publishBrowserPaneChrome('browser:a', chrome({ agentActive: true, agentAction: 'click', url: 'https://example.com/due' }));
  expect([woken, getDrivenPanes().get('browser:a')]).toEqual([1, 'click']);
  retireBrowserPaneChrome('browser:a');
  expect([woken, getDrivenPanes().size]).toEqual([2, 0]);
  off();
});
