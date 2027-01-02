/**
 * OFFLOAD=local bun test client/src/hooks/usePresenceSummary.test.ts
 *
 * @covers PRESENCE-COUNTS-01
 */
import { afterEach, expect, test } from 'bun:test';
import { rememberCounts } from './usePresenceSummary';

const globals = globalThis as unknown as Record<string, unknown>;
const previousStorage = globals.localStorage;

afterEach(() => {
  globals.localStorage = previousStorage;
});

test('a poll that changed only the age of the sample rewrites nothing', () => {
  let stored: string | null = null;
  let writes = 0;
  globals.localStorage = {
    getItem: () => stored,
    setItem: (_key: string, value: string) => {
      stored = value;
      writes += 1;
    },
  };
  const sample = { openSessions: 3, externalSessions: 1, externalWorking: 0, workingSessions: 2, activeTasks: 4, focusProject: 'demo', stale: false };
  // The age travels with the counts and is no part of their type.
  const polled = (ageMs: number, workingSessions = sample.workingSessions) => ({ ...sample, workingSessions, ageMs });

  rememberCounts(polled(120));
  rememberCounts(polled(8_150));
  rememberCounts(polled(16_180));
  expect(writes).toBe(1);

  rememberCounts(polled(120, 5));
  expect(writes).toBe(2);
  expect(JSON.parse(stored!).workingSessions).toBe(5);
});
