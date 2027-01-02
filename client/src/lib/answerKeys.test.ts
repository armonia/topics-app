import { describe, expect, test } from 'bun:test';
import { REFLEX_MS, dialogKey, isConsentClass, isConsentQuestion, keyFocusOf, keyPress, questionKey, type KeyFocus, type KeyPress, type MainKey } from './answerKeys';

/** @covers DIALOG-02 */
/** @covers ASK-16 */

const press = (key: string, over: Partial<KeyPress> = {}): KeyPress => ({ key, mod: false, shift: false, alt: false, repeat: false, composing: false, ...over });
const enter = press('Enter');
const modEnter = press('Enter', { mod: true });

describe('dialogKey', () => {
  const at = (p: KeyPress, key: MainKey, focus: KeyFocus = 'none', over: { openForMs?: number; disabled?: boolean } = {}) =>
    dialogKey(p, { focus, openForMs: over.openForMs ?? 1000, main: { key, disabled: over.disabled ?? false } });

  test('Enter does the main action when it can be undone', () => {
    expect(at(enter, 'enter')).toBe('confirm');
    expect(at(modEnter, 'enter')).toBe('confirm');
  });

  test('what cannot be undone takes Cmd+Enter, and plain Enter does nothing', () => {
    expect(at(enter, 'mod')).toBe('swallow');
    expect(at(enter, 'mod', 'line')).toBe('swallow');
    expect(at(modEnter, 'mod')).toBe('confirm');
  });

  test('a held key, a key too early and a disabled button answer nothing', () => {
    for (const key of ['enter', 'mod'] as const) {
      expect(at({ ...modEnter, repeat: true }, key)).toBe('swallow');
      expect(at(modEnter, key, 'none', { openForMs: REFLEX_MS - 1 })).toBe('swallow');
      expect(at(modEnter, key, 'none', { disabled: true })).toBe('swallow');
    }
    expect(at(enter, 'enter', 'none', { openForMs: REFLEX_MS })).toBe('confirm');
    // The early Enter does not press a focused button either.
    expect(at(enter, 'enter', 'button', { openForMs: 10 })).toBe('swallow');
  });

  test('a composition keeps its Enter, whatever the modifier', () => {
    expect(at({ ...enter, composing: true }, 'enter', 'line')).toBe('pass');
    expect(at({ ...modEnter, composing: true }, 'mod', 'line')).toBe('pass');
  });

  test('a button reached with Tab is pressed by its own Enter', () => {
    expect(at(enter, 'enter', 'button')).toBe('pass');
    expect(at(enter, 'mod', 'button')).toBe('pass');
    expect(at(modEnter, 'mod', 'button')).toBe('confirm');
  });

  test('one line: Enter answers. Many lines: Enter breaks the line and Cmd+Enter answers', () => {
    expect(at(enter, 'form', 'line')).toBe('confirm');
    expect(at(enter, 'form', 'text')).toBe('pass');
    expect(at({ ...enter, repeat: true }, 'form', 'text')).toBe('pass');
    expect(at(modEnter, 'form', 'text')).toBe('confirm');
    expect(at(enter, 'form', 'own')).toBe('pass');
  });

  test('without a main answer, or with another key, nothing is taken', () => {
    expect(dialogKey(enter, { focus: 'none', openForMs: 1000, main: null })).toBe('pass');
    expect(at(press('a'), 'enter')).toBe('pass');
    expect(at({ ...enter, shift: true }, 'enter')).toBe('pass');
  });
});

describe('questionKey', () => {
  type State = Parameters<typeof questionKey>[1];
  /** Three options and the free answer; each answers by itself. */
  const base: State = { focus: 'option', openForMs: 1000, count: 4, at: null, fieldAt: 3, fieldEmpty: true, multi: false, consent: false, leaves: true, picked: null, canSend: false, busy: false };
  const q = (p: KeyPress, over: Partial<State> = {}) => questionKey(p, { ...base, ...over });

  test('the arrows move and stop at the ends', () => {
    expect(q(press('ArrowDown'))).toEqual({ do: 'move', at: 0 });
    expect(q(press('ArrowUp'))).toEqual({ do: 'move', at: 3 });
    expect(q(press('ArrowDown'), { at: 1 })).toEqual({ do: 'move', at: 2 });
    expect(q(press('ArrowDown'), { at: 3 })).toEqual({ do: 'move', at: 3 });
    expect(q(press('ArrowUp'), { at: 0 })).toEqual({ do: 'move', at: 0 });
  });

  test('Enter gives the highlighted option, and nothing when none is', () => {
    expect(q(enter, { at: 1 })).toEqual({ do: 'pick', at: 1 });
    expect(q(enter)).toEqual({ do: 'swallow' });
  });

  test('1-9 give an option at once; the number of the free answer goes to its field', () => {
    expect(q(press('2'))).toEqual({ do: 'pick', at: 1 });
    expect(q(press('4'))).toEqual({ do: 'move', at: 3 });
    expect(q(press('5'))).toEqual({ do: 'pass' });
    expect(q(press('2'), { focus: 'text' })).toEqual({ do: 'pass' });
  });

  test('a held key, a key too early and a send under way answer nothing', () => {
    for (const p of [enter, modEnter, press('1')]) {
      expect(q({ ...p, repeat: true }, { at: 0 })).toEqual({ do: 'swallow' });
      expect(q(p, { at: 0, openForMs: REFLEX_MS - 1 })).toEqual({ do: 'swallow' });
      expect(q(p, { at: 0, busy: true })).toEqual({ do: 'swallow' });
    }
    expect(q({ ...enter, composing: true }, { at: 0 })).toEqual({ do: 'pass' });
  });

  test('words in the free field were typed after the question: their Enter is never too early', () => {
    const typed = { focus: 'line', at: 3, fieldEmpty: false, canSend: true, openForMs: 10 } as const;
    expect(q(enter, typed)).toEqual({ do: 'pass' });
    expect(q(modEnter, typed)).toEqual({ do: 'send' });
    expect(q(enter, { ...typed, fieldEmpty: true })).toEqual({ do: 'swallow' });
  });

  test('consent: a plain Enter gives no option, on any focus, and says which key does; a number only highlights', () => {
    for (const focus of ['option', 'send', 'none', 'composer'] as const) {
      expect(q(enter, { at: 0, consent: true, focus })).toEqual({ do: 'refuse', at: 0 });
    }
    // Nothing to say where Cmd+Enter would do nothing either, or where the key came by reflex.
    expect(q(enter, { consent: true })).toEqual({ do: 'swallow' });
    expect(q(enter, { at: 0, consent: true, multi: true, leaves: false })).toEqual({ do: 'swallow' });
    expect(q({ ...enter, repeat: true }, { at: 0, consent: true })).toEqual({ do: 'swallow' });
    expect(q(enter, { at: 0, consent: true, openForMs: 10 })).toEqual({ do: 'swallow' });
    expect(q(press('1'), { consent: true })).toEqual({ do: 'move', at: 0 });
    expect(q(modEnter, { at: 0, consent: true })).toEqual({ do: 'answer', at: 0 });
    expect(q({ ...enter, shift: true }, { at: 0, consent: true })).toEqual({ do: 'swallow' });
    // The other buttons of the question keep their Enter.
    expect(q(enter, { at: 0, consent: true, focus: 'button' })).toEqual({ do: 'pass' });
  });

  test('consent: a sentence written by hand leaves on a plain Enter, with the guards still up', () => {
    const typed = { consent: true, focus: 'line', at: 3, fieldEmpty: false, canSend: true } as const;
    expect(q(enter, typed)).toEqual({ do: 'pass' });
    expect(q(enter, { ...typed, fieldEmpty: true, canSend: false })).toEqual({ do: 'swallow' });
    expect(q({ ...enter, repeat: true }, typed)).toEqual({ do: 'swallow' });
    expect(q(enter, { ...typed, busy: true })).toEqual({ do: 'swallow' });
    // A draft may be in the field as the question appears.
    expect(q(enter, { ...typed, openForMs: REFLEX_MS - 1 })).toEqual({ do: 'swallow' });
    expect(q({ ...enter, composing: true }, typed)).toEqual({ do: 'pass' });
    expect(q({ ...enter, shift: true }, typed)).toEqual({ do: 'pass' });
    // Many lines: the same new line as in every other question.
    expect(q(enter, { ...typed, focus: 'text' })).toEqual(q(enter, { ...typed, focus: 'text', consent: false }));
  });

  test('consent: the space bar does not press the option the arrows brought the focus to', () => {
    // A plan, a permission, money: down from the chat field, then a sentence with a space in it.
    expect(q(press(' '), { at: 0, consent: true })).toEqual({ do: 'swallow' });
    expect(q(press(' '), { at: 0 })).toEqual({ do: 'pass' });
    // Where the option is only marked, and in the free answer, a space is what it always was.
    expect(q(press(' '), { at: 0, consent: true, leaves: false })).toEqual({ do: 'pass' });
    expect(q(press(' '), { at: 3, consent: true, focus: 'text' })).toEqual({ do: 'pass' });
  });

  test('multiple choice: Enter does nothing, Cmd+Enter sends what is marked', () => {
    const marking = { multi: true, leaves: false, at: 1 };
    expect(q(enter, marking)).toEqual({ do: 'swallow' });
    expect(q(press('2'), marking)).toEqual({ do: 'pick', at: 1 });
    expect(q(modEnter, marking)).toEqual({ do: 'swallow' });
    expect(q(modEnter, { ...marking, canSend: true })).toEqual({ do: 'send' });
    expect(q(press(' '), marking)).toEqual({ do: 'pass' });
  });

  test('a form: Enter marks, Enter again on the marked one sends', () => {
    expect(q(enter, { leaves: false, at: 1 })).toEqual({ do: 'pick', at: 1 });
    expect(q(enter, { leaves: false, at: 1, picked: 1, canSend: true })).toEqual({ do: 'send' });
    expect(q(modEnter, { leaves: false, at: 1 })).toEqual({ do: 'answer', at: 1 });
  });

  test('the free answer: Enter is its own, Cmd+Enter sends it, the arrows leave it only empty', () => {
    expect(q(enter, { focus: 'text', at: 3 })).toEqual({ do: 'pass' });
    expect(q(modEnter, { focus: 'text', at: 3, canSend: true })).toEqual({ do: 'send' });
    expect(q(press('ArrowUp'), { focus: 'line', at: 3 })).toEqual({ do: 'move', at: 2 });
    expect(q(press('ArrowUp'), { focus: 'line', at: 3, fieldEmpty: false })).toEqual({ do: 'pass' });
  });

  test('from the empty chat field: down goes in, Enter answers, numbers and up are not taken', () => {
    const composer = { focus: 'composer' as const };
    expect(q(press('ArrowDown'), composer)).toEqual({ do: 'move', at: 0 });
    expect(q(press('ArrowDown'), { ...composer, at: 2 })).toEqual({ do: 'move', at: 2 });
    expect(q(press('ArrowUp'), { ...composer, at: 2 })).toEqual({ do: 'pass' });
    expect(q(press('1'), composer)).toEqual({ do: 'pass' });
    expect(q(enter, { ...composer, at: 2 })).toEqual({ do: 'pick', at: 2 });
    // Something written in the question's own form is not sent from here.
    expect(q(enter, { ...composer, leaves: false, canSend: true })).toEqual({ do: 'swallow' });
  });
});

test('the consent classes', () => {
  expect(['money', 'public', 'people', 'irreversible'].every(isConsentClass)).toBe(true);
  expect([undefined, null, 'visual', 'gesture'].some(isConsentClass)).toBe(false);
});

test('a question that releases cards or switches jobs on is a consent, whatever its class', () => {
  const plain = { class: 'decision', options: [{}, {}] };
  expect(isConsentQuestion(plain)).toBe(false);
  expect(isConsentQuestion({ ...plain, options: [{ approve_task_ids: [] }, { enable_job_ids: [] }] })).toBe(false);
  expect(isConsentQuestion({ ...plain, options: [{}, { approve_task_ids: ['a1b2c3d4'] }] })).toBe(true);
  expect(isConsentQuestion({ ...plain, options: [{ enable_job_ids: ['e5f6a7b8'] }, {}] })).toBe(true);
  expect(isConsentQuestion({ ...plain, options: [{ approve_command: 'rm -rf /a' }, {}] })).toBe(true);
  expect(isConsentQuestion({ ...plain, confirmation: true })).toBe(true);
  expect(isConsentQuestion({ ...plain, class: 'money' })).toBe(true);
});

test('Ctrl counts as Cmd, and 229 is a composition', () => {
  const raw = { key: 'Enter', metaKey: false, ctrlKey: true, shiftKey: false, altKey: false, repeat: false, isComposing: false, keyCode: 13 };
  expect(keyPress(raw).mod).toBe(true);
  expect(keyPress({ ...raw, keyCode: 229 }).composing).toBe(true);
});

test('what the focus rests on', () => {
  const el = (tagName: string, attrs: Record<string, string> = {}) =>
    ({ tagName, type: attrs.type, isContentEditable: false, hasAttribute: (n: string) => n in attrs, getAttribute: (n: string) => attrs[n] ?? null }) as unknown as Element;
  expect(keyFocusOf(null)).toBe('none');
  expect(keyFocusOf(el('TEXTAREA'))).toBe('text');
  expect(keyFocusOf(el('INPUT', { type: 'text' }))).toBe('line');
  expect(keyFocusOf(el('INPUT', { type: 'radio' }))).toBe('none');
  expect(keyFocusOf(el('INPUT', { type: 'radio', 'data-answer-option': '0' }))).toBe('option');
  expect(keyFocusOf(el('BUTTON'))).toBe('button');
  expect(keyFocusOf(el('BUTTON', { 'data-answer-send': '' }))).toBe('send');
  expect(keyFocusOf(el('INPUT', { type: 'text', 'data-own-enter': '' }))).toBe('own');
});
