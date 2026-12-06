/**
 * @covers BOARD-DEFER-01
 */
import { describe, expect, test } from 'bun:test';
import { deferredToFoot, isDeferred } from './deferredCards';

const NOW = Date.parse('2026-11-30T12:00:00Z');
const hours = (h: number) => new Date(NOW + h * 3_600_000).toISOString();
const base = { status: 'todo' as const, wakeAt: undefined, scheduled: undefined, blockedByTaskId: null, blockedBy: null };
const none = new Map<string, { status: 'todo' | 'done'; archived: boolean }>();

describe('deferred cards', () => {
  test('a schedule past a day is later, one inside is not', () => {
    expect(isDeferred({ ...base, scheduled: { by: 'x', at: hours(48) } }, none as never, NOW)).toBe(true);
    expect(isDeferred({ ...base, scheduled: { by: 'x', at: hours(2) } }, none as never, NOW)).toBe(false);
  });
  test('wakeAt in five days is later on backlog', () => {
    expect(isDeferred({ ...base, status: 'backlog', wakeAt: hours(120) }, none as never, NOW)).toBe(true);
  });
  test('open blocker is later; done or archived blocker is not', () => {
    const open = { ...base, blockedByTaskId: 'b', blockedBy: { id: 'b', text: 't', status: 'todo', archived: false } };
    expect(isDeferred(open as never, none as never, NOW)).toBe(true);
    expect(isDeferred({ ...open, blockedBy: { ...open.blockedBy, status: 'done' } } as never, none as never, NOW)).toBe(false);
    expect(isDeferred({ ...open, blockedBy: { ...open.blockedBy, archived: true } } as never, none as never, NOW)).toBe(false);
  });
  test('unknown blocker is never later; in_progress is never later', () => {
    expect(isDeferred({ ...base, blockedByTaskId: 'zz' } as never, none as never, NOW)).toBe(false);
    expect(isDeferred({ ...base, status: 'in_progress', scheduled: { by: 'x', at: hours(900) } }, none as never, NOW)).toBe(false);
  });
  test('later cards sink to the foot of the column and none is dropped', () => {
    const a = { ...base, id: 'a', wakeAt: hours(99) }; const b = { ...base, id: 'b' }; const c = { ...base, id: 'c' };
    expect(deferredToFoot([a, b, c], none as never, NOW).map((t) => t.id)).toEqual(['b', 'c', 'a']);
  });
});
