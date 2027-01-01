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

  rememberCounts({ ...sample, ageMs: 120 });
  rememberCounts({ ...sample, ageMs: 8_150 });
  rememberCounts({ ...sample, ageMs: 16_180 });
  expect(writes).toBe(1);

  rememberCounts({ ...sample, workingSessions: 5, ageMs: 120 });
  expect(writes).toBe(2);
  expect(JSON.parse(stored!).workingSessions).toBe(5);
});
