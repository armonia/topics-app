/** @covers FEEDCOST-02 */
import { describe, expect, test } from 'bun:test';
import { NO_FILTERS } from './constants';
import { filtersNarrowDone, routeUnloadedDone, type UnloadedDoneView } from './unloadedDone';

const flat: UnloadedDoneView = { olderDone: 180, doneShown: true, detail: 'grid', grouped: false, single: false, filtersNarrow: false, doneColumns: 1 };

describe('routeUnloadedDone', () => {
  test('with Done on screen they are all loaded, and the flat Done column counts them until they land', () => {
    // The origin chips count closed cards by owner and channel: no total stands in for that.
    expect(routeUnloadedDone(flat)).toEqual({ column: 180, loadAll: true });
    expect(routeUnloadedDone({ ...flat, detail: 'list' })).toEqual({ column: 180, loadAll: true });
  });

  test('a view that cannot place them adds nothing while they travel', () => {
    for (const v of [
      { ...flat, filtersNarrow: true },
      { ...flat, grouped: true },
      { ...flat, single: true },
      { ...flat, detail: 'table' },
      { ...flat, detail: 'plan' },
      { ...flat, doneColumns: 2 },
      // The workflow view counts every step, Done hidden or not.
      { ...flat, detail: 'workflow', doneShown: false },
    ]) expect(routeUnloadedDone(v)).toEqual({ column: 0, loadAll: true });
  });

  test('with Done hidden, or nothing left on the server, nothing moves', () => {
    expect(routeUnloadedDone({ ...flat, doneShown: false, filtersNarrow: true })).toEqual({ column: 0, loadAll: false });
    expect(routeUnloadedDone({ ...flat, olderDone: 0, filtersNarrow: true })).toEqual({ column: 0, loadAll: false });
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
