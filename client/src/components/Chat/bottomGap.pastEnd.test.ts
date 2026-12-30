/** @covers CHAT-SCROLL-03 */
import { expect, test } from 'bun:test';
import { pastEndTarget } from './bottomGap';

test('the two measured views past the end are put back at the end', () => {
  expect(pastEndTarget({ scrollTop: 34655, scrollHeight: 35051, clientHeight: 1364 })).toBe(33687);
  expect(pastEndTarget({ scrollTop: 4882, scrollHeight: 6144, clientHeight: 1364 })).toBe(4780);
});

test('a view at the end, above it, or off by the browser rounding stays', () => {
  for (const scrollTop of [4780, 4780.5, 1200]) expect(pastEndTarget({ scrollTop, scrollHeight: 6144, clientHeight: 1364 })).toBeNull();
  expect(pastEndTarget({ scrollTop: 0, scrollHeight: 300, clientHeight: 1364 })).toBeNull();
});
