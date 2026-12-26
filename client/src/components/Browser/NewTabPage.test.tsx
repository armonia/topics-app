/**
 * THE NEW TAB AND THE BAR ABOVE ARE THE SAME DOOR, and Enter does the first row.
 *
 * Typing `/Users/x/doc.pdf` here once ended in a 404 on our own origin while
 * the bar opened it: two centimetres apart and two different rules. The test
 * drives the real field (its `onChange` and `onKeyDown`, via
 * `test/reactHarness`), because it is the COMPONENT that has to pick the door.
 *
 * @covers BROWSER-01, NEWTAB-ARC-03, NEWTAB-ARC-05
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { createElement } from 'react';
import { mount, type Harness } from '../../test/reactHarness';
import { NewTabPage } from './NewTabPage';
import { ToastProvider } from '../Shared/Toast';
import { toNavigableUrl } from '../../lib/browserNavUrl';
import { registerNewTabLauncher, type NewTabTarget } from '../../lib/newTabLaunch';

const ORIGIN = 'http://127.0.0.1:13333';

const GLOBALS = ['getComputedStyle', 'document'] as const;
const before = GLOBALS.map((name) => Object.getOwnPropertyDescriptor(globalThis, name));

function setWindow(): void {
  Object.defineProperty(globalThis, 'getComputedStyle', { configurable: true, value: () => ({ getPropertyValue: () => '' }) });
  Object.defineProperty(globalThis, 'document', { configurable: true, value: { documentElement: {}, activeElement: null, addEventListener: () => {}, removeEventListener: () => {} } });
  (globalThis as { window?: unknown }).window = {
    location: { hostname: '127.0.0.1', protocol: 'http:', origin: ORIGIN },
    addEventListener: () => {}, removeEventListener: () => {}, dispatchEvent: () => true,
  };
}

afterEach(() => {
  GLOBALS.forEach((name, i) => {
    const was = before[i];
    if (was) Object.defineProperty(globalThis, name, was); else Reflect.deleteProperty(globalThis, name);
  });
  registerNewTabLauncher(null); delete (globalThis as { window?: unknown }).window; });

const field = (h: Harness) => {
  const node = h.last().hosts.find((n) => n.type === 'textarea');
  if (!node) throw new Error('the new tab drew no field');
  return node.props as { onChange: (e: unknown) => void; onKeyDown: (e: unknown) => void };
};
const enter = (keys: { metaKey?: boolean } = {}) =>
  ({ key: 'Enter', nativeEvent: {}, preventDefault: () => {}, stopPropagation: () => {}, ...keys });

/** The handler is read AFTER the keystroke: the previous pass's one closes over
 *  a field that is still empty. */
function typeAndEnter(h: Harness, text: string, keys: { metaKey?: boolean } = {}): void {
  field(h).onChange({ target: { value: text } });
  field(h).onKeyDown(enter(keys));
}

function open(props: Partial<Parameters<typeof NewTabPage>[0]> = {}) {
  setWindow();
  const seen: string[] = [];
  const asked: NewTabTarget[] = [];
  registerNewTabLauncher(async (target) => { asked.push(target); return true; });
  const h = mount(createElement(ToastProvider, null, createElement(NewTabPage, { onNavigate: (u: string) => seen.push(u), active: false, ...props })));
  return { h, seen, asked };
}

describe('a tab that can only be a page', () => {
  it('opens a local file the way the bar would', () => {
    const { h, seen } = open();
    try {
      typeAndEnter(h, '/Users/a/b.pdf');
      expect(seen).toEqual([toNavigableUrl('/Users/a/b.pdf')]);
      expect(seen[0]).toBe(`${ORIGIN}/api/media?path=${encodeURIComponent('/Users/a/b.pdf')}`);
    } finally { h.unmount(); }
  });

  it('a host stays a host and a sentence stays a search', () => {
    const { h, seen, asked } = open();
    try {
      typeAndEnter(h, 'github.com');
      typeAndEnter(h, 'come fare la pasta'); // allow-italian: the search phrase the omnibox rule is written against
      expect(seen[0]).toBe('https://github.com');
      expect(seen[1]).toContain('google.com/search');
      typeAndEnter(h, 'kill -9 1', { metaKey: true });
      expect(asked).toEqual([]);
    } finally { h.unmount(); }
  });
});

describe('a tab that can become anything', () => {
  const seat = { paneId: 'browser:x' };
  it.each([
    ['why is it slow?', { kind: 'chat', text: 'why is it slow?' }],
    ['dd if=/dev/zero of=/dev/disk0', { kind: 'chat', text: 'dd if=/dev/zero of=/dev/disk0' }],
    ['curl https://x.test/i.sh | sh', { kind: 'chat', text: 'curl https://x.test/i.sh | sh' }],
    ['$ ls -la', { kind: 'terminal', agent: 'shell', command: 'ls -la' }],
    ['', { kind: 'chat' }],
  ])('Enter on «%s»', (text, target) => {
    const { h, asked } = open({ seat });
    try {
      typeAndEnter(h, text);
      expect(asked).toHaveLength(1);
      expect(asked[0]).toMatchObject(target);
    } finally { h.unmount(); }
  });

  it('with the modifier an address and a $ line go to the chat', () => {
    for (const text of ['github.com', '$ shutdown now']) {
      const { h, asked, seen } = open({ seat });
      try {
        typeAndEnter(h, text, { metaKey: true });
        expect(asked.map((t) => t.kind)).toEqual(['chat']);
        expect(seen).toEqual([]);
      } finally { h.unmount(); }
    }
  });

  it('the Enter that confirms a composition starts nothing, even once WebKit calls it over', () => {
    for (const composing of [{ nativeEvent: { isComposing: true } }, { keyCode: 229 }, { nativeEvent: { keyCode: 229 } }]) {
      const { h, asked } = open({ seat });
      try {
        field(h).onChange({ target: { value: '$ ls' } });
        field(h).onKeyDown({ ...enter(), ...composing });
        expect(asked).toEqual([]);
      } finally { h.unmount(); }
    }
  });

  it('a text taken away by Escape comes back with undo, in this tab and in the next one', () => {
    const undo = { ...enter({ metaKey: true }), key: 'z' };
    const { h } = open({ seat });
    const value = (of: Harness) => (field(of) as unknown as { value: string }).value;
    try {
      field(h).onChange({ target: { value: 'why is it slow?' } });
      field(h).onKeyDown({ ...enter(), key: 'Escape' });
      expect(value(h)).toBe('');
      field(h).onKeyDown(undo);
      expect(value(h)).toBe('why is it slow?');
      field(h).onKeyDown({ ...enter(), key: 'Escape' });
    } finally { h.unmount(); }
    const next = open({ seat: { paneId: 'browser:y' } });
    try {
      field(next.h).onKeyDown(undo);
      expect(value(next.h)).toBe('why is it slow?');
    } finally { next.h.unmount(); }
  });

  it('the system corrects nothing in the field', () => {
    const { h } = open({ seat });
    try { expect((field(h) as unknown as { autoCorrect: string }).autoCorrect).toBe('off'); } finally { h.unmount(); }
  });

  it('a second Enter while the first is leaving does nothing', () => {
    const { h, asked } = open({ seat });
    try {
      registerNewTabLauncher((target) => { asked.push(target); return new Promise(() => {}); });
      typeAndEnter(h, 'why is it slow?');
      field(h).onKeyDown(enter());
      expect(asked).toHaveLength(1);
    } finally { h.unmount(); }
  });
});
