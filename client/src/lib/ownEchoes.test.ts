/** @covers WINDOW-08 */
import { describe, expect, test } from 'bun:test';
import { ownEchoes } from './ownEchoes';

describe('the text an editor told its parent', () => {
  test('coming back late, one at a time, is never a change from outside', () => {
    const echoes = ownEchoes();
    for (const text of ['m', 'mi', 'min', 'mine']) echoes.told(text);
    expect(['m', 'mi', 'min', 'mine'].map((text) => echoes.isBack(text))).toEqual([true, true, true, true]);
  });

  test('several told while the page was busy come back as the last one only', () => {
    const echoes = ownEchoes();
    for (const text of ['m', 'mi', 'min']) echoes.told(text);
    expect(echoes.isBack('min')).toBe(true);
    // Back to an earlier text now is a choice of the person: the text on the disk, taken again.
    expect(echoes.isBack('m')).toBe(false);
  });

  test('a text from outside is let in, and what was on its way back does not cover it', () => {
    const echoes = ownEchoes();
    echoes.told('mine');
    expect(echoes.isBack('theirs')).toBe(false);
    expect(echoes.isBack('mine')).toBe(false);
  });

  test('a parent that hands nothing back does not make it grow', () => {
    const echoes = ownEchoes();
    for (let i = 0; i < 500; i++) echoes.told(`text ${i}`);
    expect(echoes.isBack('text 0')).toBe(false);
  });
});
