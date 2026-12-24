/** @covers NEWTAB-ARC-01 */
import { expect, test } from 'bun:test';
import { isComposingKey } from './isComposingKey';

test('a key of an input method is told from a plain one, on a DOM event and on a React one', () => {
  expect(isComposingKey({ isComposing: true })).toBe(true);
  expect(isComposingKey({ keyCode: 229 })).toBe(true);
  expect(isComposingKey({ nativeEvent: { isComposing: true } })).toBe(true);
  // WebKit: the composition is already over on the Enter that confirms it.
  expect(isComposingKey({ keyCode: 13, nativeEvent: { isComposing: false, keyCode: 229 } })).toBe(true);
  expect(isComposingKey({ keyCode: 13, nativeEvent: { isComposing: false, keyCode: 13 } })).toBe(false);
});
