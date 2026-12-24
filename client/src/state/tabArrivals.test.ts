/** @covers NEWTAB-ARC-05 */
import { expect, test } from 'bun:test';
import { holdArrivals, whenArrivalsOpen } from './tabArrivals';

test('what arrives during a hold is applied in order when the last hold closes, once', () => {
  const seen: number[] = [];
  whenArrivalsOpen(() => seen.push(0));
  expect(seen).toEqual([0]);
  const first = holdArrivals();
  const second = holdArrivals();
  whenArrivalsOpen(() => seen.push(1));
  whenArrivalsOpen(() => seen.push(2));
  first();
  first();
  expect(seen).toEqual([0]);
  second();
  expect(seen).toEqual([0, 1, 2]);
  whenArrivalsOpen(() => seen.push(3));
  expect(seen).toEqual([0, 1, 2, 3]);
});
