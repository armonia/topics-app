/**
 * Which folder colours stay light, so an amber or red row does not sink in them.
 *
 * @covers TOPIC-FOLDER-03
 */
import { describe, expect, test } from 'bun:test';
import { FOLDER_COLORS } from './folderDialog';
import { isWarmTint } from './islandTint';

describe('isWarmTint', () => {
  test('of the folder colours: amber, red and pink', () => {
    expect(FOLDER_COLORS.filter(isWarmTint)).toEqual(['#f59e0b', '#ef4444', '#ec4899']);
  });
  test('both ends of the wheel, never a grey nor what is not a colour', () => {
    expect(['#ff0000', '#ff0010', '#ffee00'].map(isWarmTint)).toEqual([true, true, true]);
    expect(['#808080', '#8a8480', '#303a4d', 'tomato'].map(isWarmTint)).toEqual([false, false, false, false]);
  });
});
