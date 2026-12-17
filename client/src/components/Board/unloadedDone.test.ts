/** @covers FEEDCOST-02 */
import { describe, expect, test } from 'bun:test';
import { NO_FILTERS } from './constants';
import { filtersNarrowDone, unloadedInDoneColumn, type UnloadedDoneView } from './unloadedDone';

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
