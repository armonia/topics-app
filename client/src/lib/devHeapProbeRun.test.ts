/**
 * A long heap probe run must survive a reload of the window that started it
 * (card 17fede3d: armed for 180 minutes, it died after 30 at the first reload)
 * and must not be picked up by any other window.
 *
 * @covers LEAK-01
 */
import { describe, test, expect } from 'bun:test';
import { planRun } from './devHeapProbe';

const MIN = 60_000;

describe('planRun', () => {
  test('a short run stays one-shot: the flag goes off at once', () => {
    const run = planRun({ armed: true }, undefined, 'w1', 0);
    expect(run.action).toBe('run');
    if (run.action === 'run') expect(run.flag).toEqual({ armed: false });
  });

  test('a long run claims a deadline and the window instead of disarming', () => {
    const run = planRun({ armed: true, minutes: 180 }, undefined, 'w1', 1_000);
    expect(run.action).toBe('run');
    if (run.action !== 'run') return;
    expect(run.flag).toEqual({ armed: true, minutes: 180, until: 1_000 + 180 * MIN, owner: 'w1' });
    expect(run.resumed).toBe(false);
  });

  test('after a reload the same window resumes and keeps its series', () => {
    const until = 180 * MIN;
    const previous = { until, series: [{ at: 'a' }, { at: 'b' }] };
    const run = planRun({ armed: true, minutes: 180, until, owner: 'w1' }, previous, 'w1', 30 * MIN);
    expect(run.action).toBe('run');
    if (run.action !== 'run') return;
    expect(run.resumed).toBe(true);
    expect(run.series).toHaveLength(2);
    expect(run.until).toBe(until);
  });

  test('a series from an older run is not carried into the new one', () => {
    const run = planRun({ armed: true, minutes: 180, until: 999 * MIN, owner: 'w1' }, { until: 5, series: [{}] }, 'w1', 0);
    expect(run.action === 'run' && run.series.length).toBe(0);
  });

  test('another window leaves the run alone', () => {
    expect(planRun({ armed: true, minutes: 180, until: 180 * MIN, owner: 'w1' }, undefined, 'w2', 0).action).toBe('skip');
  });

  test('a window adopts a run whose owner went quiet for two intervals, series included', () => {
    // 2026-12-06: the app relaunched, the new webview had a new id, and the run sat armed and silent.
    const until = 180 * MIN;
    const previous = { until, series: [{ at: new Date(0).toISOString() }, { at: new Date(5 * MIN).toISOString() }] };
    const run = planRun({ armed: true, minutes: 180, until, owner: 'w1' }, previous, 'w2', 70 * MIN);
    expect(run.action).toBe('run');
    if (run.action !== 'run') return;
    expect(run.flag).toEqual({ armed: true, minutes: 180, until, owner: 'w2' });
    expect(run.adopted).toBe(true);
    expect(run.resumed).toBe(true);
    expect(run.series).toHaveLength(2);
  });

  test('an owner that wrote within two intervals keeps its run', () => {
    const until = 180 * MIN;
    const previous = { until, series: [{ at: new Date(60 * MIN).toISOString() }] };
    // ...and the other window plans to look again just after the two-interval mark.
    expect(planRun({ armed: true, minutes: 180, until, owner: 'w1' }, previous, 'w2', 69 * MIN)).toEqual({
      action: 'skip',
      retryInMs: MIN + 5_000,
    });
  });

  test('past the deadline the flag is switched off', () => {
    expect(planRun({ armed: true, minutes: 180, until: 10, owner: 'w1' }, undefined, 'w1', 11)).toEqual({
      action: 'finish',
      flag: { armed: false },
    });
  });
});
