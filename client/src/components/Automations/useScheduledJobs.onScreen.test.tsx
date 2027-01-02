/**
 * The list of scheduled jobs is read on a round while the page is on screen,
 * not at all while it is not, and at once on return. The real hook runs on the
 * hook runtime of `test/reactHarness`, with a clock moved by hand.
 *
 * That the page tells the hook it went behind another tab is the browser's to
 * see (`tests/e2e/automations.spec.ts`).
 *
 * @covers SCHED-09
 */
import { afterEach, beforeEach, describe, expect, jest, test } from 'bun:test';
import { mount, type Harness } from '../../test/reactHarness';
import { useScheduledJobs } from './useScheduledJobs';

const realFetch = globalThis.fetch;
let reads = 0;
let onScreen = true;
let harness: Harness;

function Probe() {
  useScheduledJobs(onScreen);
  return null;
}

/** Moves the clock, then lets the reads it started answer. */
async function pass(ms: number): Promise<void> {
  jest.advanceTimersByTime(ms);
  for (let i = 0; i < 20; i++) await Promise.resolve();
}

beforeEach(() => {
  jest.useFakeTimers();
  reads = 0;
  onScreen = true;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    if (String(input).includes('/api/scheduled-jobs')) reads++;
    return new Response(JSON.stringify({ jobs: [] }), { headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
});

afterEach(() => {
  harness.unmount();
  jest.useRealTimers();
  globalThis.fetch = realFetch;
});

describe('SCHED-09: the reading of the scheduled jobs follows the page', () => {
  test('read on a round while on screen, never while not, again at once on return', async () => {
    harness = mount(<Probe />);
    await pass(0);
    expect(reads).toBe(1);
    await pass(15_000);
    await pass(15_000);
    expect(reads).toBe(3);

    onScreen = false;
    harness.rerender();
    await pass(120_000);
    expect(reads).toBe(3);

    onScreen = true;
    harness.rerender();
    await pass(0);
    expect(reads).toBe(4);
  });
});
