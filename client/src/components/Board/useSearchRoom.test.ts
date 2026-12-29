/** @covers KANBAN-SEARCH-ROOM-01 */
import { describe, expect, test } from 'bun:test';
import { fitBar, fitSearch, type Fold } from './useSearchRoom';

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
  test('a field with words in it grows, but never over the first project', () => {
    expect(fitSearch({ ...row, room: 900 }).filled).toBe(384);
    expect(fitSearch({ ...row, room: 500 }).filled).toBe(260);
  });
});

describe('the words that give way before a project filter', () => {
  const at = (room: Record<Fold, number>) => {
    const asked: Fold[] = [];
    const fit = fitBar((fold) => { asked.push(fold); return { ...row, room: room[fold] }; });
    return { fold: fit.fold, hint: fit.hint, asked };
  };
  test('room for all of it: every word stays, and nothing else is measured', () => {
    expect(at({ none: 476, views: 676, all: 756 })).toEqual({ fold: 'none', hint: 'long', asked: ['none'] });
  });
  test("the views' names go before the first filter, and before the long hint", () => {
    expect(at({ none: 300, views: 500, all: 580 })).toMatchObject({ fold: 'views', hint: 'long' });
    expect(at({ none: 475, views: 675, all: 755 })).toMatchObject({ fold: 'views', hint: 'long' });
  });
  test("the orchestrator's name goes only when that was not enough", () => {
    expect(at({ none: 352, views: 352, all: 430 })).toMatchObject({ fold: 'views', hint: 'short' });
    expect(at({ none: 351, views: 351, all: 430 })).toMatchObject({ fold: 'all', hint: 'short' });
  });
  test('no fold makes the room: the name stays', () => {
    expect(at({ none: 200, views: 200, all: 280 }).fold).toBe('views');
  });
});
