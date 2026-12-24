/**
 * The writer under the formatters that already printed this shape: what they
 * showed before it moved to `shared/duration.ts` stays the same, to the character.
 *
 * @covers KANBAN-WORK-CLOCK-01
 */
import { expect, test } from 'bun:test';
import { durationText } from '../../../shared/duration';
import { fmtLive } from '../components/Board/format';
import { formatDurationMs } from '../components/Chat/toolGrouping';
import { formatTurnElapsed } from '../state/turnClock';
import { formatElapsedCompact, formatElapsedShort, formatRunningFor } from '../state/workLongevity';

const S = 1000, M = 60 * S, H = 60 * M;

test('durationText', () => {
  expect([0, 42 * S, 7 * M + 5 * S, H + 2 * M].map((ms) => durationText(ms))).toEqual(['0s', '42s', '7m', '1h 02m']);
  expect(durationText(7 * M + 5 * S, { seconds: true })).toBe('7m 05s');
  expect(durationText(59_600, { round: true })).toBe('1m');
});

test('the formatters over it print what they printed', () => {
  const rows: Array<[number, string, string, string, string, string, string]> = [
    // ms, compact, short, runningFor, turn, live, durationMs
    [12_400, '1m', '12s', '12s', '12s', '12s', '12s'],
    [59_600, '1m', '59s', '59s', '59s', '1m 00s', '1m 00s'],
    [125_000, '2m', '2m', '2m', '2m 05s', '2m 05s', '2m 05s'],
    [H + 2 * M + 40 * S, '1h 02m', '1h 02m', '1h 02m', '1h 02m', '1h 02m', '1h 02m'],
    [26 * H, '26h 00m', '26h 00m', '26h 00m', '26h 00m', '26h 00m', '26h 00m'],
  ];
  for (const [ms, ...printed] of rows) {
    expect([formatElapsedCompact(ms), formatElapsedShort(ms), formatRunningFor(ms), formatTurnElapsed(ms), fmtLive(ms), formatDurationMs(ms)]).toEqual(printed);
  }
  expect([formatElapsedCompact(-1), formatTurnElapsed(NaN), formatRunningFor(-5)]).toEqual(['', '', '']);
});
