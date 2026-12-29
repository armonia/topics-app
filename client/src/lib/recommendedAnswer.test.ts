/**
 * The recommended answer comes first, and only one does.
 * @covers KANBAN-ASK-WORKING-01
 */
import { expect, test } from 'bun:test';
import { recommendedFirst } from './recommendedAnswer';

const first = (options: { label: string; recommended?: boolean }[]) => recommendedFirst(options, (o) => o.recommended === true).map((o) => o.label);

test('the recommended one first, the others as they were asked', () => {
  expect(first([{ label: 'A' }, { label: 'B' }, { label: 'C', recommended: true }])).toEqual(['C', 'A', 'B']);
  expect(first([{ label: 'A', recommended: true }, { label: 'B' }])).toEqual(['A', 'B']);
  expect(first([{ label: 'A' }, { label: 'B' }])).toEqual(['A', 'B']);
});

test('two marked: the first one counts, the other keeps its place', () => {
  expect(first([{ label: 'A' }, { label: 'B', recommended: true }, { label: 'C', recommended: true }])).toEqual(['B', 'A', 'C']);
});
