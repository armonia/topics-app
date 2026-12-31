/** @covers BUNDLE-TOAST-03 */
import { expect, test } from 'bun:test';
import { isLoadSlow, trackRetry } from './slowLoad';

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

test('a load is said to be slow only past the wait, and until the last one ends', async () => {
  const quick = trackRetry(30);
  quick();
  const a = trackRetry(5), b = trackRetry(5);
  expect(isLoadSlow()).toBe(false);
  await wait(40);
  expect(isLoadSlow()).toBe(true);
  a();
  a();
  expect(isLoadSlow()).toBe(true);
  b();
  expect(isLoadSlow()).toBe(false);
});
