/**
 * A description half rewritten, a reload, and meanwhile an agent writes a new
 * one: the old draft must not go over it on the way out.
 *
 * @covers TDRAFT-04
 */
import { useEffect, useState } from 'react';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { InlineTextArea } from './InlineTextArea';
import { __resetTextDrafts } from '../../state/textDrafts';
import { mount, type Harness } from '../../test/reactHarness';

const disk = new Map<string, string>();
const before = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');

beforeAll(() => {
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      get length() { return disk.size; },
      key: (i: number) => [...disk.keys()][i] ?? null,
      getItem: (k: string) => disk.get(k) ?? null,
      setItem: (k: string, v: string) => { disk.set(k, String(v)); },
      removeItem: (k: string) => { disk.delete(k); },
    },
  });
});
afterAll(() => {
  if (before) Object.defineProperty(globalThis, 'localStorage', before);
  else delete (globalThis as { localStorage?: Storage }).localStorage;
});

const field = (h: Harness) => h.last().hosts.find((n) => n.type === 'textarea')!.props as {
  value: string;
  onChange: (e: { target: { value: string }; currentTarget: unknown }) => void;
  onBlur: (e: { relatedTarget: null }) => void;
};
const type = (h: Harness, text: string) =>
  field(h).onChange({ target: { value: text }, currentTarget: { style: {}, scrollHeight: 0 } });
const warned = (h: Harness) => h.last().hosts.some((n) => n.props['data-testid'] === 'draft-conflict');

describe('a field edited in place', () => {
  test('warns and saves nothing when the value changed under the draft', () => {
    const saved: (string | null)[] = [];
    const open = (value: string) =>
      mount(<InlineTextArea value={value} draftKey="t:conflict" label="d" placeholder="" onDone={(next) => { saved.push(next); }} />);
    const first = open('the old description');
    type(first, 'the old description, half rewritten');
    first.unmount();
    __resetTextDrafts();

    const again = open('what the agent wrote');
    expect(field(again).value).toBe('the old description, half rewritten');
    expect(warned(again)).toBe(true);
    field(again).onBlur({ relatedTarget: null });
    expect(saved).toEqual([null]);
    expect([...disk.values()]).toContain('the old description, half rewritten');
  });

  test('saves as before when nobody else touched the value', () => {
    const saved: (string | null)[] = [];
    const h = mount(<InlineTextArea value="one" draftKey="t:calm" label="d" placeholder="" onDone={(next) => { saved.push(next); }} />);
    type(h, 'one and two');
    expect(warned(h)).toBe(false);
    field(h).onBlur({ relatedTarget: null });
    expect(saved).toEqual(['one and two']);
  });

  /** The field on a card whose saved value somebody else rewrites. */
  const onCard = (key: string, first: string) => {
    const saved: (string | null)[] = [];
    const card = { write: (_next: string) => {} };
    function Card() {
      const [value, setValue] = useState(first);
      useEffect(() => { card.write = setValue; }, []);
      return <InlineTextArea value={value} draftKey={key} label="d" placeholder="" onDone={(next) => { saved.push(next); }} />;
    }
    const h = mount(<Card />);
    return { h, saved, write: (next: string) => h.batch(() => card.write(next)) };
  };

  test('saves nothing when left untouched while somebody else wrote the value', () => {
    const { h, saved, write } = onCard('t:untouched', 'what was there');
    write('what the agent wrote');
    expect(field(h).value).toBe('what the agent wrote');
    field(h).onBlur({ relatedTarget: null });
    expect(saved).toEqual([null]);
    expect([...disk.keys()].filter((k) => k.includes('t:untouched'))).toEqual([]);
  });

  test('keeps the text a person chose over the new one, even if it is the one they started from', () => {
    const { h, saved, write } = onCard('t:keep', 'as it started');
    type(h, 'as it started, and more');
    write('what the agent wrote');
    type(h, 'as it started');
    const keep = h.last().hosts.find((n) => n.type === 'button')!.props as { onClick: () => void };
    h.batch(keep.onClick);
    field(h).onBlur({ relatedTarget: null });
    expect(saved).toEqual(['as it started']);
  });
});
