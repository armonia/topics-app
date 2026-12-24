/** @covers KANBAN-WORK-METER-01, KANBAN-WORK-METER-03 */
import { describe, expect, test } from 'bun:test';
import { cardIsMetered, cardWork, childWork, meterReading, meterStepMs, type MeterWork } from './meterReading';

const MIN = 60_000;
const NOW = Date.parse('2026-12-24T12:00:00Z');
const plan = { firstMs: 40 * MIN, reviseAtMs: 30 * MIN, revisedMs: 65 * MIN };
const at = (min: number, more: Partial<MeterWork> = {}): MeterWork => ({
  clock: { bookedMs: 0, since: new Date(NOW - min * MIN).toISOString(), plan }, state: 'working', ...more,
});
const line = (w: MeterWork) => meterReading(w, NOW).line!;

describe('meterReading', () => {
  test('without an estimate there is time and no line', () => {
    const r = meterReading({ clock: { bookedMs: 14 * MIN + 59_000 }, state: 'still' }, NOW);
    expect(r).toEqual({ state: 'still', workedMin: 14, line: null });
  });

  test('the mark is the estimate, with road after it', () => {
    expect(line(at(20))).toMatchObject({ againstMin: 40, revised: false, pastMin: -20, now: 39, mark: 78, late: false });
  });

  test('once revised the first estimate stays on the line and only the time past it is late', () => {
    expect(line(at(31))).toMatchObject({ firstMin: 40, againstMin: 65, revised: true, first: 48, mark: 78, late: false });
    expect(line(at(52))).toMatchObject({ againstMin: 65, pastMin: -13, late: true });
  });

  test('past the estimate the mark steps back and the dot stays in sight', () => {
    const l = line(at(130));
    expect(l.now).toBe(95);
    expect(l.mark).toBeCloseTo(47.5, 1);
    expect(l.pastMin).toBe(65);
  });

  test('taken up again, the line is cut where the work had stopped, and a crowd of cuts is one', () => {
    expect(line(at(20)).cuts).toEqual([]);
    expect(line(at(20, { cuts: [10 * MIN, 10.2 * MIN, 15 * MIN, 20 * MIN] })).cuts).toEqual([19.5, 29.3]);
  });

  test('finished work is held against the FIRST estimate', () => {
    expect(line(at(52, { state: 'done' }))).toMatchObject({ againstMin: 40, revised: false, pastMin: 12, late: true });
  });

  test('a step is a divisor of the minute, finer for short work', () => {
    const step = (firstMin: number) => meterStepMs({ bookedMs: 0, plan: { firstMs: firstMin * MIN, reviseAtMs: null, revisedMs: null } });
    expect([5, 40, 70, 120, 400].map(step)).toEqual([10_000, 10_000, 20_000, 30_000, 60_000]);
    expect(meterStepMs({ bookedMs: 0 })).toBe(60_000);
  });
});

test('a card says its state from its column, its dispatch and its clock', () => {
  const since = new Date(NOW).toISOString();
  const state = (c: Parameters<typeof cardWork>[0]) => cardWork(c).state;
  expect(state({ status: 'in_progress', workSince: since })).toBe('working');
  expect(state({ status: 'in_progress' })).toBe('still');
  expect(state({ status: 'in_progress', dispatchState: 'failed' })).toBe('failed');
  expect(state({ status: 'review' })).toBe('done');
  // Handed over while its column still says in progress: finished, not stopped. Taken up again, it works.
  expect(state({ status: 'in_progress', dispatchState: 'delivered' })).toBe('done');
  expect(state({ status: 'in_progress', dispatchState: 'delivered', workSince: since })).toBe('working');
  // Closed by hand after a failure: it is done, like `taskCardPhase` says.
  expect(state({ status: 'done', dispatchState: 'failed' })).toBe('done');
});

test('a sub-agent that waits is not at work', () => {
  const child = (state: 'working' | 'waiting' | 'awaiting') => childWork({ state, startedAt: new Date(NOW).toISOString(), estimate: plan }).state;
  expect([child('working'), child('waiting'), child('awaiting')]).toEqual(['working', 'still', 'still']);
});

test('a card that failed shows its time where the board puts it back', () => {
  for (const status of ['todo', 'backlog']) {
    expect(cardIsMetered({ status, dispatchState: 'failed', agentMs: 18 * MIN, estimate: plan })).toBe(true);
    expect(cardWork({ status, dispatchState: 'failed', agentMs: 18 * MIN, estimate: plan }).state).toBe('failed');
    // Queued again, or never sent: its old time is not a piece of work going on.
    expect(cardIsMetered({ status, dispatchState: 'queued', agentMs: 18 * MIN, estimate: plan })).toBe(false);
    expect(cardIsMetered({ status, dispatchState: 'failed', agentMs: 18 * MIN })).toBe(false);
  }
  expect(cardIsMetered({ status: 'in_progress' })).toBe(false);
  expect(cardIsMetered({ status: 'in_progress', workSince: new Date(NOW).toISOString() })).toBe(true);
});
