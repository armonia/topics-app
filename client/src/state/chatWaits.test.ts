/** @covers CHAT-WORK-01 */
import { expect, test } from 'bun:test';
import { groupWaits } from './chatWaits';

test('several waits on one thing are one row, from the oldest', () => {
  const at = (h: number) => new Date(Date.UTC(2026, 0, 1, h)).toISOString();
  expect(groupWaits([
    { kind: 'pr', label: 'PR #12', startedAt: at(9) }, { kind: 'pr', label: 'PR #12 ', startedAt: at(7) },
    { kind: 'command', label: 'bun test', startedAt: at(8) }, { kind: 'monitor', label: 'build', startedAt: '' },
  ])).toEqual([
    { key: 'PR #12', kind: 'pr', label: 'PR #12', count: 2, since: Date.parse(at(7)) },
    { key: 'build', kind: 'monitor', label: 'build', count: 1 },
  ]);
});
