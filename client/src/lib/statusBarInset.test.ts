/** @covers LAYOUT-STATUSBAR-01 */
import { describe, expect, test } from 'bun:test';
import { statusBarInset } from './statusBarInset';

describe('the status bar over an iPad on its side', () => {
  const ipad = { tablet: true, standalone: true };

  test('10 points are not a status bar: the page keeps 32', () => {
    expect(statusBarInset({ ...ipad, inset: 10 })).toBe(32);
  });

  test('upright, on the ones with a Home button, and where the page starts below the bar, the system is right', () => {
    for (const inset of [32, 24, 20, 0]) expect(statusBarInset({ ...ipad, inset })).toBeNull();
  });

  test('not in a browser tab, and not on anything else', () => {
    expect(statusBarInset({ tablet: true, standalone: false, inset: 10 })).toBeNull();
    expect(statusBarInset({ tablet: false, standalone: true, inset: 10 })).toBeNull();
  });
});
