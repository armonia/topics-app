/** @covers FEEDCOST-02 */
import { describe, expect, test } from 'bun:test';
import { NO_FILTERS } from './constants';
import { doneNeedsFullRead, filtersNarrowDone, filtersSearchDone, unloadedInDoneColumn, type UnloadedDoneView } from './unloadedDone';

const flat: UnloadedDoneView = { olderDone: 180, doneShown: true, detail: 'grid', grouped: false, single: false, filtersNarrow: false, doneColumns: 1 };

describe('unloadedInDoneColumn', () => {
  test('the flat Done column counts the missing closed cards while the full read travels', () => {
    expect(unloadedInDoneColumn(flat)).toBe(180);
    expect(unloadedInDoneColumn({ ...flat, detail: 'list' })).toBe(180);
  });

  test('where the number cannot be placed the column adds nothing', () => {
    for (const v of [
      { ...flat, filtersNarrow: true },
      { ...flat, grouped: true },
      { ...flat, single: true },
      { ...flat, detail: 'table' },
      { ...flat, detail: 'plan' },
      { ...flat, doneColumns: 2 },
      { ...flat, doneShown: false },
    ]) expect(unloadedInDoneColumn(v)).toBe(0);
  });
});

describe('filtersNarrowDone', () => {
  test('every axis that can hide a closed card counts; hiding in-progress cards does not', () => {
    expect(filtersNarrowDone(NO_FILTERS)).toBe(false);
    expect(filtersNarrowDone({ ...NO_FILTERS, hideInProgress: true })).toBe(false);
    expect(filtersNarrowDone({ ...NO_FILTERS, text: 'login' })).toBe(true);
    expect(filtersNarrowDone({ ...NO_FILTERS, labels: ['bug'] as never })).toBe(true);
    expect(filtersNarrowDone({ ...NO_FILTERS, owners: ['me'] })).toBe(true);
    expect(filtersNarrowDone({ ...NO_FILTERS, channels: ['discord'] })).toBe(true);
    expect(filtersNarrowDone({ ...NO_FILTERS, forYou: true })).toBe(true);
    expect(filtersNarrowDone({ ...NO_FILTERS, needsMe: true })).toBe(true);
    expect(filtersNarrowDone({ ...NO_FILTERS, person: ['Ada'] })).toBe(true);
  });
});

describe('when the board must read every closed card', () => {
  const flat: UnloadedDoneView = { olderDone: 2000, doneShown: true, detail: 'grid', grouped: false, single: false, filtersNarrow: false, doneColumns: 1 };
  test('the flat Done column opens on the newest ones: no full read', () => {
    expect(doneNeedsFullRead(flat, false)).toBe(false);
  });
  test('«For you» and the origin filters do not search the closed cards', () => {
    expect(filtersSearchDone({ ...NO_FILTERS, forYou: true, needsMe: true, owners: ['me'], channels: ['x'] })).toBe(false);
    expect(doneNeedsFullRead({ ...flat, filtersNarrow: true }, filtersSearchDone({ ...NO_FILTERS, forYou: true }))).toBe(false);
  });
  test('a search, or a view that cannot place the rest, reads them all', () => {
    expect(doneNeedsFullRead(flat, filtersSearchDone({ ...NO_FILTERS, text: 'x' }))).toBe(true);
    expect(doneNeedsFullRead({ ...flat, grouped: true }, false)).toBe(true);
    expect(doneNeedsFullRead({ ...flat, detail: 'workflow' }, false)).toBe(true);
    expect(doneNeedsFullRead({ ...flat, doneColumns: 2 }, false)).toBe(true);
  });
  test('Done hidden, or nothing left on the server: nothing to read', () => {
    expect(doneNeedsFullRead({ ...flat, doneShown: false }, true)).toBe(false);
    expect(doneNeedsFullRead({ ...flat, olderDone: 0 }, true)).toBe(false);
  });
});
