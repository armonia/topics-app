/**
 * HOW A RENAME ENDS: what is saved, and that it always ends. The gestures with a
 * real focus are in `tests/e2e/window-title.spec.ts`.
 *
 * @covers LAYOUT-TITLE-03
 */
import { describe, expect, test } from 'bun:test';
import { mount } from '../../test/reactHarness';
import { RenameField } from './RenameField';

/** A field open on `name`, with what it saved and how many times it ended. */
function open(name: string, options?: Parameters<typeof mount>[1]) {
  const saved: string[] = [];
  let ended = 0;
  let value = name;
  const Host = () => <RenameField value={value} onSave={(next) => saved.push(next)} onDone={() => { ended += 1; }} ariaLabel="Name" />;
  const field = mount(<Host />, options);
  const input = () => field.last().hosts.find((h) => h.type === 'input')!.props as Record<string, (e: unknown) => void>;
  return {
    saved, ended: () => ended,
    type: (text: string) => input().onChange!({ target: { value: text } }),
    press: (key: string) => input().onKeyDown!({ key, nativeEvent: {}, stopPropagation() {}, preventDefault() {} }),
    blur: () => input().onBlur!({}),
    leave: () => field.unmount(),
    renamedElsewhere: (next: string) => { value = next; field.rerender(); },
  };
}

describe('RenameField', () => {
  test('a field taken away saves what was typed and ends the rename, once', () => {
    const f = open('Fatture');
    f.type('Fatture di  dicembre ');
    f.leave();
    expect(f.saved).toEqual(['Fatture di dicembre']);
    expect(f.ended()).toBe(1);
  });

  test('taken away untouched or empty, it ends and saves nothing', () => {
    for (const text of [null, '   ']) {
      const f = open('Fatture');
      if (text !== null) f.type(text);
      f.leave();
      expect(f.saved).toEqual([]);
      expect(f.ended()).toBe(1);
    }
  });

  test('Escape cancels and Enter saves, and the field going away after them adds nothing', () => {
    const cancelled = open('Fatture');
    cancelled.type('Altro');
    cancelled.press('Escape');
    cancelled.leave();
    expect(cancelled.saved).toEqual([]);
    expect(cancelled.ended()).toBe(1);
    const saved = open('Fatture');
    saved.type('Altro');
    saved.press('Enter');
    saved.leave();
    expect(saved.saved).toEqual(['Altro']);
    expect(saved.ended()).toBe(1);
  });

  test('the rehearsal of StrictMode does not end it: only a field out of the document does', () => {
    const f = open('Fatture', { strict: true, node: () => ({ isConnected: true, focus() {}, setSelectionRange() {}, value: 'Fatture', parentElement: null }) });
    expect(f.ended()).toBe(0);
    f.type('Fatture di dicembre');
    f.leave();
    expect(f.saved).toEqual(['Fatture di dicembre']);
    expect(f.ended()).toBe(1);
  });

  test('a name changed elsewhere meanwhile is not put back by an untouched field', () => {
    for (const end of ['blur', 'leave'] as const) {
      const f = open('Potresti sistemare i rimborsi');
      f.renamedElsewhere('Rimborsi di dicembre');
      f[end]();
      expect(f.saved).toEqual([]);
      expect(f.ended()).toBe(1);
    }
  });

  test('a name typed over one changed elsewhere is saved', () => {
    const f = open('Potresti sistemare i rimborsi');
    f.renamedElsewhere('Rimborsi di dicembre');
    f.type('Rimborsi');
    f.blur();
    expect(f.saved).toEqual(['Rimborsi']);
  });
});
