/** @covers BROWSER-GROUND-01 */
import { describe, expect, test } from 'bun:test';
import { firstPageArrived } from './NativePageWait';

describe('firstPageArrived', () => {
  test('a pane that has not been seen loading yet is still waiting', () => {
    expect(firstPageArrived(false, false, '')).toBe(false);
  });
  test('a load under way is not a page', () => {
    expect(firstPageArrived(true, true, '')).toBe(false);
  });
  test('a load that ended is, title or not', () => {
    expect(firstPageArrived(true, false, '')).toBe(true);
  });
  test('a page too quick to be seen loading says its title', () => {
    expect(firstPageArrived(false, false, 'Example')).toBe(true);
  });
});
