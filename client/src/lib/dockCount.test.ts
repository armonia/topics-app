/** @covers HOLD-31 */
import { describe, expect, test } from 'bun:test';
import { dockCountMode, dockNumber } from './dockCount';

describe('dockNumber', () => {
  test('lit keeps the ledger total, whatever the list says', () => {
    expect(dockNumber('lit', 7, 2)).toBe(7);
  });
  test('needs-you counts the rows of the list', () => {
    expect(dockNumber('needs-you', 7, 2)).toBe(2);
    expect(dockNumber('needs-you', 7, 0)).toBe(0);
  });
  test('needs-you before the list was read falls back to the ledger', () => {
    expect(dockNumber('needs-you', 7, null)).toBe(7);
  });
  test('an unknown setting is lit', () => {
    expect(dockCountMode('other')).toBe('lit');
    expect(dockCountMode(null)).toBe('lit');
    expect(dockCountMode('needs-you')).toBe('needs-you');
  });
});
