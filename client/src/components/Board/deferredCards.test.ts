/**
 * @covers BOARD-DEFER-01
 */
import { describe, expect, test } from 'bun:test';
import { isDeferred, parseDeferHorizon, splitDeferred } from './deferredCards';

const NOW = Date.parse('2026-11-30T12:00:00Z');
const hours = (h: number) => new Date(NOW + h * 3_600_000).toISOString();
const base = { status: 'todo' as const, wakeAt: undefined, scheduled: undefined, blockedByTaskId: null, blockedBy: null };
const none = new Map<string, { status: 'todo' | 'done'; archived: boolean }>();

describe('deferred cards', () => {
  test('a schedule past the horizon folds, one inside stays', () => {
    expect(isDeferred({ ...base, scheduled: { by: 'x', at: hours(48) } }, none as never, 24, NOW)).toBe(true);
    expect(isDeferred({ ...base, scheduled: { by: 'x', at: hours(2) } }, none as never, 24, NOW)).toBe(false);
  });
  test('wakeAt past the horizon folds on backlog', () => {
    expect(isDeferred({ ...base, status: 'backlog', wakeAt: hours(100) }, none as never, 24, NOW)).toBe(true);
  });
  test('open blocker folds; done or archived blocker does not', () => {
    const open = { ...base, blockedByTaskId: 'b', blockedBy: { id: 'b', text: 't', status: 'todo', archived: false } };
    expect(isDeferred(open as never, none as never, 24, NOW)).toBe(true);
    expect(isDeferred({ ...open, blockedBy: { ...open.blockedBy, status: 'done' } } as never, none as never, 24, NOW)).toBe(false);
    expect(isDeferred({ ...open, blockedBy: { ...open.blockedBy, archived: true } } as never, none as never, 24, NOW)).toBe(false);
  });
  test('unknown blocker stays visible; horizon 0 folds nothing; in_progress never folds', () => {
    expect(isDeferred({ ...base, blockedByTaskId: 'zz' } as never, none as never, 24, NOW)).toBe(false);
    expect(isDeferred({ ...base, scheduled: { by: 'x', at: hours(900) } }, none as never, 0, NOW)).toBe(false);
    expect(isDeferred({ ...base, status: 'in_progress', scheduled: { by: 'x', at: hours(900) } }, none as never, 24, NOW)).toBe(false);
  });
  test('split keeps order and parse defaults to 24', () => {
    const a = { ...base, id: 'a' }; const b = { ...base, id: 'b', wakeAt: hours(99), status: 'backlog' as const };
    const r = splitDeferred([a, b], none as never, 24, NOW);
    expect(r.active.map((t) => t.id)).toEqual(['a']);
    expect(r.later.map((t) => t.id)).toEqual(['b']);
    expect(parseDeferHorizon(null)).toBe(24);
    expect(parseDeferHorizon('-3')).toBe(24);
    expect(parseDeferHorizon('0')).toBe(0);
  });
});
