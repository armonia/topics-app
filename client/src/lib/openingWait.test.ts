/** @covers CHAT-OPENWAIT-01 */
import { expect, test } from 'bun:test';
import { LOADING_ROWS_AFTER_MS, beginWait, endWait } from './openingWait';

test('a chat that opens waits the whole threshold', () => {
  expect(beginWait('a', 1_000)).toBe(LOADING_ROWS_AFTER_MS);
});

test('from its code to its list it is one wait, whoever lets go first', () => {
  beginWait('b', 1_000);
  // React draws the list before it takes the other one away.
  expect(beginWait('b', 1_400)).toBe(LOADING_ROWS_AFTER_MS - 400);
  endWait('b', 1_401);
  beginWait('c', 1_000);
  endWait('c', 1_300);
  expect(beginWait('c', 1_350)).toBe(LOADING_ROWS_AFTER_MS - 350);
});

test('a chat late already shows them at once', () => {
  beginWait('d', 1_000);
  expect(beginWait('d', 5_000)).toBe(0);
});

test('opened again later it is a new wait', () => {
  beginWait('e', 1_000);
  endWait('e', 1_500);
  expect(beginWait('e', 9_000)).toBe(LOADING_ROWS_AFTER_MS);
});
