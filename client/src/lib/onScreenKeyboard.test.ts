import { describe, expect, test } from 'bun:test';
import { readVisibleArea } from './onScreenKeyboard';

// The numbers are the ones read on an iPhone 17 and an iPad Pro 11 (iOS 26.5) on 27/12.
const iphone = 812, iphoneFlat = 402, ipad = 1108, ipadFlat = 748;

describe('readVisibleArea', () => {
  /** @covers KEYBOARD-01 */
  test('the keyboard reserves what it covers, on a phone and on a tablet, upright and flat', () => {
    expect(readVisibleArea(iphone, { height: 409, offsetTop: 0, scale: 1 })).toEqual({ open: true, top: 0, bottom: 403, height: 409 });
    expect(readVisibleArea(ipad, { height: 768, offsetTop: 0, scale: 1 })).toEqual({ open: true, top: 0, bottom: 340, height: 768 });
    expect(readVisibleArea(ipadFlat, { height: 320, offsetTop: 0, scale: 1 })).toEqual({ open: true, top: 0, bottom: 428, height: 320 });
  });

  /** @covers KEYBOARD-01 */
  test('the page Safari scrolled to the field is followed, wholly or in part', () => {
    expect(readVisibleArea(iphone, { height: 409, offsetTop: 403, scale: 1 })).toEqual({ open: true, top: 403, bottom: 0, height: 409 });
    expect(readVisibleArea(iphone, { height: 409, offsetTop: 62, scale: 1 })).toEqual({ open: true, top: 62, bottom: 341, height: 409 });
  });

  /** @covers KEYBOARD-02 */
  test('a phone turned on its side and back still sees its keyboard: no reading depends on the one before', () => {
    expect(readVisibleArea(iphoneFlat, { height: 402, offsetTop: 0, scale: 1 }).open).toBe(false);
    expect(readVisibleArea(iphone, { height: 812, offsetTop: 0, scale: 1 }).open).toBe(false);
    expect(readVisibleArea(iphone, { height: 409, offsetTop: 0, scale: 1 }).open).toBe(true);
  });

  /** @covers KEYBOARD-03 */
  test('fingers zooming in are not a keyboard, and a keyboard under a zoom still is', () => {
    expect(readVisibleArea(iphone, { height: 406, offsetTop: 200, scale: 2 }).open).toBe(false);
    expect(readVisibleArea(iphoneFlat, { height: 327, offsetTop: 75, scale: 1.23 }).open).toBe(false);
    expect(readVisibleArea(iphone, { height: 204.5, offsetTop: 300, scale: 2 })).toEqual({ open: true, top: 0, bottom: 403, height: 409 });
  });

  /** @covers KEYBOARD-03 */
  test('a hardware or a floating keyboard covers nothing, and nothing is reserved', () => {
    const nothing = { open: false, top: 0, bottom: 0, height: ipad };
    expect(readVisibleArea(ipad, { height: 1108, offsetTop: 0, scale: 1 })).toEqual(nothing);
    expect(readVisibleArea(ipad, { height: 1093, offsetTop: 0, scale: 1 })).toEqual(nothing);
    expect(readVisibleArea(ipad, null)).toEqual(nothing);
  });

  /** @covers KEYBOARD-03 */
  test('the bar iOS shows with a hardware keyboard covers its own strip, and only that', () => {
    expect(readVisibleArea(1162, { height: 1096, offsetTop: 0, scale: 1 })).toEqual({ open: true, top: 0, bottom: 66, height: 1096 });
    expect(readVisibleArea(iphone, { height: 744, offsetTop: 0, scale: 1 })).toEqual({ open: true, top: 0, bottom: 68, height: 744 });
  });
});
