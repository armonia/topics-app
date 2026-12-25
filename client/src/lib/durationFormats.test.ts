/**
 * One writer under every formatter of a duration: one shape on every surface.
 *
 * @covers KANBAN-WORK-CLOCK-01
 */
import { expect, test } from 'bun:test';
import { ageText, durationText } from '../../../shared/duration';
import { fmtLive, fmtMs } from '../components/Board/format';
import { formatDurationMs } from '../components/Chat/toolGrouping';
import { formatTurnElapsed } from '../state/turnClock';
import { formatElapsedCompact, formatElapsedShort, formatRunningFor } from '../state/workLongevity';

const S = 1000, M = 60 * S, H = 60 * M;

test('durationText', () => {
  expect([0, 42 * S, 7 * M + 5 * S, H + 2 * M].map((ms) => durationText(ms))).toEqual(['0 s', '42 s', '7 min', '1 h 02']);
  expect(durationText(7 * M + 5 * S, { seconds: true })).toBe('7 min 05 s');
  expect(durationText(59_600, { round: true })).toBe('1 min');
});

test('the formatters over it print its shape', () => {
  const rows: Array<[number, string, string, string, string, string, string]> = [
    // ms, compact, short, runningFor, turn, live, durationMs
    [12_400, '1 min', '12 s', '12 s', '12 s', '12 s', '12 s'],
    [59_600, '1 min', '59 s', '59 s', '59 s', '1 min 00 s', '1 min 00 s'],
    [125_000, '2 min', '2 min', '2 min', '2 min 05 s', '2 min 05 s', '2 min 05 s'],
    [H + 2 * M + 40 * S, '1 h 02', '1 h 02', '1 h 02', '1 h 02', '1 h 02', '1 h 02'],
    [26 * H, '26 h 00', '26 h 00', '26 h 00', '26 h 00', '26 h 00', '26 h 00'],
  ];
  for (const [ms, ...printed] of rows) {
    expect([formatElapsedCompact(ms), formatElapsedShort(ms), formatRunningFor(ms), formatTurnElapsed(ms), fmtLive(ms), formatDurationMs(ms)]).toEqual(printed);
  }
  expect([42 * S, 7 * M, H + 12 * M].map(fmtMs)).toEqual(['42 s', '7 min', '1 h 12']);
  expect([formatElapsedCompact(-1), formatTurnElapsed(NaN), formatRunningFor(-5)]).toEqual(['', '', '']);
});

test('an age is one figure and its unit, with the space', () => {
  const D = 24 * H;
  expect([20 * S, 5 * M, 3 * H, 2 * D, 30 * D, 65 * D].map((ms) => ageText(ms, 'it'))).toEqual(['ora', '5 min', '3 h', '2 g', '1 mese', '2 mesi']);
  expect([-S, 5 * M, 3 * H, 2 * D, 65 * D].map((ms) => ageText(ms))).toEqual(['now', '5 min', '3 h', '2 d', '2 mo']);
  expect(ageText(NaN)).toBe('');
});
