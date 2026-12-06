/**
 * A quick relaunch of the app in the middle of a long heap probe run (card
 * 17fede3d). The new window gets a new id, finds the run owned by the old one,
 * and the old one's last sample is still fresh (under two intervals), so the
 * first look must skip. Before the fix it skipped once at boot and never looked
 * again: the run sat armed and silent until its deadline. Now the skip plans a
 * retry, and the retry reads the LIVE rows (not the boot snapshot) and adopts.
 *
 * Enters through `initDevHeapProbe`, the function the app bootstrap calls.
 *
 * @covers LEAK-01
 */
import { describe, test, expect, afterEach } from 'bun:test';
import { initDevHeapProbe, planRun } from './devHeapProbe';
import { __resetArmingSnapshotForTests } from './devProbeProtocol';
import { dispatchFrame } from './wsFrameBus';

const MIN = 60_000;
const g = globalThis as Record<string, unknown>;
const saved: Record<string, unknown> = {};
const STUBBED = ['window', 'document', 'sessionStorage', 'fetch', 'setTimeout', 'setInterval', 'clearInterval'] as const;

afterEach(() => {
  for (const k of STUBBED) g[k] = saved[k];
  __resetArmingSnapshotForTests();
});

const flush = async (): Promise<void> => {
  for (let i = 0; i < 10; i += 1) await new Promise((r) => (saved.setTimeout as typeof setTimeout)(r, 0));
};

describe('initDevHeapProbe after a quick relaunch', () => {
  test('the new window retries and adopts the run once the old owner goes quiet', async () => {
    for (const k of STUBBED) saved[k] = g[k];
    const now = Date.now();
    const until = now + 170 * MIN;
    const flag = { armed: true, minutes: 180, until, owner: 'old-window' };
    const live: Record<string, unknown> = {
      'dev-heap-probe': flag,
      // Relaunched three minutes after the old window's last sample: still fresh.
      'dev-heap-probe-result': { until, series: [{ at: new Date(now - 3 * MIN).toISOString() }] },
    };
    const puts: { key: string; body: Record<string, unknown> }[] = [];
    const retries: { fn: () => void; ms: number }[] = [];

    g.window = globalThis;
    g.document = { body: {} };
    g.sessionStorage = { getItem: () => 'new-window', setItem: () => {} };
    g.setTimeout = ((fn: () => void, ms?: number) => {
      if ((ms ?? 0) >= MIN) {
        retries.push({ fn, ms: ms ?? 0 });
        return 0;
      }
      return (saved.setTimeout as typeof setTimeout)(fn, ms);
    }) as unknown as typeof setTimeout;
    g.setInterval = (() => 0) as unknown as typeof setInterval;
    g.clearInterval = (() => {}) as unknown as typeof clearInterval;
    g.fetch = (async (url: string, init?: RequestInit) => {
      const key = decodeURIComponent(String(url).split('/api/ui-state/')[1] ?? '');
      if (init?.method === 'PUT') {
        puts.push({ key, body: JSON.parse(String(init.body)) });
        return new Response('{}');
      }
      return new Response(JSON.stringify(key in live ? { value: live[key] } : null));
    }) as unknown as typeof fetch;

    const stop = initDevHeapProbe();
    dispatchFrame({ type: 'ui-state:init', data: { ...live }, meta: {} });
    await flush();

    // First look: the owner is alive, nothing is written, a retry is planned
    // for just after the owner would count as gone (7 minutes from now).
    expect(puts).toHaveLength(0);
    expect(retries).toHaveLength(1);
    expect(retries[0].ms).toBeGreaterThan(7 * MIN - 1_000);
    expect(retries[0].ms).toBeLessThan(8 * MIN);

    // The old window never wrote again: the live row now shows it silent.
    live['dev-heap-probe-result'] = { until, series: [{ at: new Date(now - 25 * MIN).toISOString() }] };
    retries[0].fn();
    await flush();

    const flagWrite = puts.find((p) => p.key === 'dev-heap-probe');
    expect(flagWrite?.body).toEqual({ ...flag, owner: 'new-window' });
    const resultWrite = puts.find((p) => p.key === 'dev-heap-probe-result');
    const series = resultWrite?.body.series as Record<string, unknown>[];
    expect(series).toHaveLength(2);
    expect(series[1].adopted).toBe(true);
    stop();
  });

  test('a retry is not planned past the deadline', () => {
    const until = 10 * MIN;
    const previous = { until, series: [{ at: new Date(5 * MIN).toISOString() }] };
    // Owner gone at 15 min, after the deadline: looking again is pointless.
    expect(planRun({ armed: true, minutes: 180, until, owner: 'w1' }, previous, 'w2', 6 * MIN)).toEqual({ action: 'skip' });
  });
});
