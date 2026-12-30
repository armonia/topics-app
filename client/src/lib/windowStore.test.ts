/**
 * One reading and one set of listeners, however many components ask.
 *
 * @covers KANBAN-108
 */
import { expect, test } from 'bun:test';
import { windowStore } from './windowStore';

test('a hundred readers share one subscription, and all hear a change', () => {
  let value = 1, listening = 0, sync = () => {};
  const store = windowStore(() => value, (s) => { listening++; sync = s; return () => { listening--; }; });
  let heard = 0;
  const offs = Array.from({ length: 100 }, () => store.subscribe(() => { heard++; }));
  expect(listening).toBe(1);
  value = 2;
  sync();
  expect([heard, store.get()]).toEqual([100, 2]);
  sync();
  expect(heard).toBe(100);
  for (const off of offs) off();
  expect(listening).toBe(0);
});

test('with nobody listening the value is read again, and an equal one keeps its identity', () => {
  let width = 10;
  const store = windowStore(() => ({ width }), () => () => {}, (a, b) => a.width === b.width);
  const first = store.get();
  expect(store.get()).toBe(first);
  width = 20;
  expect(store.get()).toEqual({ width: 20 });
});
