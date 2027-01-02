/**
 * HIDING THE GOAL STRIP: hidden, remembered per topic, still hidden after a reload.
 * No DOM in this repo: storage is a fake Map and the "reload" is reading it back.
 *
 * @covers CTX-GOAL-03
 */
import { describe, expect, test } from 'bun:test';
import { goalBarPrefsKey, readGoalBarPrefs, writeGoalBarPrefs } from './goalBarPrefs';

function fakeStorage() {
  const m = new Map<string, string>();
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v) };
}

describe('goal bar preferences', () => {
  test('default is visible and closed', () => {
    expect(readGoalBarPrefs('t1', fakeStorage())).toEqual({ hidden: false, expanded: false });
  });
  test('hidden stays hidden after a reload, per topic', () => {
    const st = fakeStorage();
    writeGoalBarPrefs('t1', { hidden: true, expanded: true }, st);
    expect(readGoalBarPrefs('t1', st)).toEqual({ hidden: true, expanded: true });
    expect(readGoalBarPrefs('t2', st)).toEqual({ hidden: false, expanded: false });
  });
  test('garbage or a throwing storage reads as the default', () => {
    const st = fakeStorage();
    st.setItem(goalBarPrefsKey('t1'), '{nope');
    expect(readGoalBarPrefs('t1', st).hidden).toBe(false);
    const broken = { getItem: () => { throw new Error('denied'); }, setItem: () => { throw new Error('denied'); } };
    expect(readGoalBarPrefs('t1', broken).hidden).toBe(false);
    expect(() => writeGoalBarPrefs('t1', { hidden: true, expanded: false }, broken)).not.toThrow();
  });
});
