/**
 * What shrinks under a running turn is put back only while there is something left to read (`useSteadyTail.ts`).
 * The wiring is measured end to end by `chat-scroll-steady.spec.ts`.
 *
 * @covers CHAT-SCROLL-02
 */
import { describe, expect, test } from 'bun:test';
import { dropOf, sameRow, staysAsItIs, staysInSight } from './useSteadyTail';

describe('dropOf', () => {
  test('a row that came down is a loss, one that went up or trembled is not', () => {
    expect(dropOf(100, 340)).toBe(240);
    expect(dropOf(100, 40)).toBe(0);
    expect(dropOf(100, 100.4)).toBe(0);
  });
});

describe('staysInSight', () => {
  const VIEW = 700;

  test('a command or a strip that goes leaves its room below the last row', () => {
    expect(staysInSight(600, 240, VIEW)).toBe(true);
  });

  test('a loss that would leave the reader over empty room is not held', () => {
    expect(staysInSight(600, 300, VIEW)).toBe(false);
    expect(staysInSight(600, 2_800, VIEW)).toBe(false);
  });
});

describe('staysAsItIs', () => {
  test('a turn with no room of its own does not move the answer over one older empty line', () => {
    expect(staysAsItIs(0, 23)).toBe(true);
    expect(staysAsItIs(0, 0)).toBe(true);
  });

  test('its own room, or more than a line of older room, is closed', () => {
    expect(staysAsItIs(58, 0)).toBe(false);
    expect(staysAsItIs(0, 180)).toBe(false);
  });
});

describe('sameRow', () => {
  const el = (shows: string, isConnected = true) => ({ shows, isConnected }) as unknown as Element;
  const key = (row: Element) => (row as unknown as { shows: string }).shows;

  // A report written again takes the hook's row out of the list (CHAT-REWRITE-01):
  // the element that drew that row then draws the report, lower than the row was.
  test('follows the message, not the element that drew it', () => {
    const reused = el('new report');
    const rows = [el('old reply'), reused];
    expect(sameRow({ row: el('new report', false), key: 'new report' }, rows, key)).toBe(reused);
    expect(sameRow({ row: reused, key: 'hook row' }, rows, key)).toBeNull();
    expect(sameRow({ row: rows[0]!, key: 'old reply' }, rows, key)).toBe(rows[0]!);
  });
});
