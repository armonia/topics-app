/** How many rounds of a job failed in a row, and since when. @covers AUTO-05 */
import { describe, expect, test } from 'bun:test';
import { t } from './i18n';
import { failedRounds, failureWords, ROUNDS_READ } from './failedRounds';

const HOUR = 3_600_000;
const NOW = Date.parse('2027-01-01T12:00:00.000Z');
/** The newest first, one an hour. */
const runs = (...status: string[]) => status.map((s, i) => {
  const at = new Date(NOW - i * HOUR).toISOString();
  return { status: s, scheduledFor: at, startedAt: at, finishedAt: s === 'running' ? null : at };
});

describe('AUTO-05: a job that keeps failing says how many times and since when', () => {
  test('the streak ends at the last good round', () => {
    expect(failedRounds(runs('error', 'timeout', 'interrupted', 'ok', 'error'))).toEqual({ times: 3, atLeast: false, since: NOW - 2 * HOUR });
    expect(failedRounds(runs('error', 'ok'))).toEqual({ times: 1, atLeast: false, since: NOW });
  });

  test('a round at work, missed or cancelled neither ends it nor counts', () => {
    expect(failedRounds(runs('running', 'error', 'missed', 'cancelled', 'error', 'ok'))).toEqual({ times: 2, atLeast: false, since: NOW - 4 * HOUR });
  });

  test('a history that is all failures is at least that many; a good last round is none', () => {
    expect(failedRounds(runs(...Array.from({ length: ROUNDS_READ }, () => 'error')))).toMatchObject({ times: ROUNDS_READ, atLeast: true });
    expect(failedRounds(runs('ok', 'error'))).toEqual({ times: 0, atLeast: false, since: null });
    expect(failedRounds([])).toEqual({ times: 0, atLeast: false, since: null });
  });

  test('the words: how many and since when, in the language of the app; one failure has words of its own', () => {
    const say = (rounds: Parameters<typeof failureWords>[0]) => failureWords(rounds, (key, vars) => t(key, 'it', vars), 'it', NOW);
    expect(say({ times: 3, atLeast: false, since: NOW - 24 * HOUR })).toBe('Fallita 3 volte, la prima: ieri');
    expect(say({ times: 20, atLeast: true, since: null })).toBe('Fallita almeno 20 volte di fila');
    expect(say({ times: 1, atLeast: false, since: NOW })).toBeNull();
    expect(say(null)).toBeNull();
  });
});
