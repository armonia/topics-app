/**
 * HIDING THE GOAL STRIP: hidden, remembered per topic, still hidden after a reload.
 * No DOM in this repo: storage is a fake Map and the "reload" is reading it back.
 *
 * @covers CTX-GOAL-03
 */
import { describe, expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import type { TopicGoal } from '../../types';
import { GoalBar, GoalBarHiddenChip } from './GoalBar';
import { goalBarPrefsKey, readGoalBarPrefs, writeGoalBarPrefs } from './goalBarPrefs';

function fakeStorage() {
  const m = new Map<string, string>();
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v) };
}
const goal = { id: 'g', topicId: 't1', content: 'Ship it', status: 'active', createdBy: 'human', steps: [], continuations: 0, idleTurns: 0, loopState: 'idle' } as unknown as TopicGoal;
const noop = () => {};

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

describe('goal bar rendering', () => {
  test('offers the hide command only when wired, and the chip is the way back', () => {
    expect(renderToStaticMarkup(<GoalBar goal={goal} onClose={noop} onEdit={noop} />)).not.toContain('goal-hide');
    expect(renderToStaticMarkup(<GoalBar goal={goal} onClose={noop} onEdit={noop} onHide={noop} />)).toContain('goal-hide');
    expect(renderToStaticMarkup(<GoalBarHiddenChip onShow={noop} />)).toContain('goal-bar-show');
  });
  test('open state is controlled when remembered', () => {
    const html = renderToStaticMarkup(<GoalBar goal={goal} expanded onExpandedChange={noop} onClose={noop} onEdit={noop} />);
    expect(html).toContain('aria-expanded="true"');
  });
});
