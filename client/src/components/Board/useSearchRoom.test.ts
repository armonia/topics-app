/** @covers KANBAN-SEARCH-ROOM-01 */
import { describe, expect, test } from 'bun:test';
import { fitSearch } from './useSearchRoom';

const row = { picker: 100, pickerWithFirst: 240, long: 236, short: 74 };

describe('who gives way in the bar', () => {
  test('both fit: the long hint', () => {
    expect(fitSearch({ ...row, room: 476 })).toEqual({ hint: 'long', empty: 236, filled: 236 });
  });
  test('one pixel less: the short hint, and the first project stays', () => {
    const fit = fitSearch({ ...row, room: 475 });
    expect(fit.hint).toBe('short');
    expect(fit.empty + row.pickerWithFirst).toBeLessThanOrEqual(475);
    expect(fit.filled + row.pickerWithFirst).toBeLessThanOrEqual(475);
  });
  test('no room for a project even beside the short one: the long hint, if it fits next to the button', () => {
    expect(fitSearch({ ...row, room: 345 }).hint).toBe('long');
    expect(fitSearch({ ...row, room: 330 }).hint).toBe('short');
  });
  test('no project filter in the row: the hint has it all', () => {
    expect(fitSearch({ ...row, picker: 0, pickerWithFirst: 0, room: 240 }).hint).toBe('long');
  });
  test('no project filter in the row and the long hint does not fit: the field still takes the room there is', () => {
    expect(fitSearch({ ...row, picker: 0, pickerWithFirst: 0, room: 200 })).toEqual({ hint: 'short', empty: 200, filled: 200 });
    expect(fitSearch({ ...row, picker: 0, pickerWithFirst: 0, room: 90 }).empty).toBe(112);
  });
  test('a field with words in it grows, but never over the first project', () => {
    expect(fitSearch({ ...row, room: 900 }).filled).toBe(384);
    expect(fitSearch({ ...row, room: 500 }).filled).toBe(260);
  });
});
