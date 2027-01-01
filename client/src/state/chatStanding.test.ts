/** @covers CHAT-WORK-02 */
import { describe, expect, test } from 'bun:test';
import type { ClosePhase, CloseWaitKind } from '../../../shared/close-state';
import { standingOf } from './chatStanding';

const state = (phase: ClosePhase, ...kinds: CloseWaitKind[]) => ({ phase, waits: kinds.map((kind) => ({ key: kind, kind, label: '' })), handoff: null });
const says = (phase: ClosePhase, ...kinds: CloseWaitKind[]) => { const s = standingOf(state(phase, ...kinds), false); return s && [s.kind, ...s.waits.map((w) => w.kind)].join(' '); };

describe('how a chat stands', () => {
  test('one word for each verdict', () => {
    expect(says('working')).toBe('onItsOwn');
    expect(says('closable')).toBe('finished');
    expect(says('undeclared')).toBeNull();
  });
  test('the person comes first, and only what is theirs is named', () => {
    expect(says('waiting', 'pr', 'question', 'card')).toBe('needsYou question');
  });
  test('it goes on by itself only on what ends by itself', () => {
    expect(says('waiting', 'goal', 'pr', 'time')).toBe('onItsOwn pr time');
    expect(says('waiting', 'parent')).toBe('onItsOwn parent');
    for (const k of ['goal', 'other', 'answer', 'unfinished'] as const) expect(says('waiting', k)).toBe(`stopped ${k}`);
  });
  test('with work going it is neither finished nor stopped, and still asks first', () => {
    for (const s of [state('waiting', 'goal'), state('closable'), state('undeclared')]) expect(standingOf(s, false, true)?.kind).toBe('onItsOwn');
    expect(standingOf(state('waiting', 'question'), false, true)?.kind).toBe('needsYou');
  });
  test('a question in view is not repeated: what else is going takes its place, or nothing', () => {
    expect(standingOf(state('waiting', 'question'), false, false, true)).toBeNull();
    expect(standingOf(state('waiting', 'question', 'pr'), false, false, true)?.kind).toBe('onItsOwn');
    expect(standingOf(state('waiting', 'question', 'person'), false, false, true)?.waits.map((w) => w.kind)).toEqual(['person']);
  });
  test('an open turn speaks for itself, and a chat of the board has no verdict', () => {
    expect(standingOf(state('waiting', 'pr'), true)).toBeNull();
    expect(standingOf(state('working', 'question', 'pr'), true)?.kind).toBe('needsYou');
    expect(standingOf(undefined, false)).toBeNull();
  });
});
