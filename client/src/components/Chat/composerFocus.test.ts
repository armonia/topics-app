/**
 * WHEN A PANE BECOMES THE FOCUSED ONE, its composer takes the focus only if
 * nobody put it somewhere on purpose.
 *
 * Measured: Enter on a fold header activates the pane (the click bubbles to
 * the panel), and 50 ms later the composer took the focus from the header, so
 * the Space that should have closed the fold went into the textarea. A control
 * inside the pane that holds the focus at that moment keeps it; a click on the
 * transcript's text (nothing focusable, or the scroller) still lands in the
 * composer, ready to write.
 * @covers CHAT-FOLD-01, COMPOSER-FOCUS-01
 */
import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { registerOpenPopover } from '../../lib/popoverRegistry';

// The page the rule reads: what is drawn over it, and the presses and the keys of the person.
const heard = new Map<string, (e: unknown) => void>();
let dialogs: Array<{ getClientRects: () => { length: number }; closest: () => unknown }> = [];
const had = Object.getOwnPropertyDescriptor(globalThis, 'document');
const fakeDocument = { addEventListener: (type: string, on: (e: unknown) => void) => { heard.set(type, on); }, querySelectorAll: () => dialogs };
const install = () => Object.defineProperty(globalThis, 'document', { configurable: true, writable: true, value: fakeDocument });
install();
// Its own copy: another file of the same run may have loaded the module with no page to listen to.
const own = './composerFocus?own-page';
const { composerMayTakeFocus } = await import(own) as typeof import('./composerFocus');
afterEach(() => { dialogs = []; heard.get('pointerdown')?.({ target: null }); install(); });
afterAll(() => {
  if (had) Object.defineProperty(globalThis, 'document', had);
  else delete (globalThis as { document?: unknown }).document;
});

/** The two DOM calls the rule makes, on plain objects: no DOM in this bench. */
function el(tag: string, attrs: Record<string, string> = {}, parent: FakeEl | null = null): FakeEl {
  const self: FakeEl = {
    tagName: tag.toUpperCase(),
    attrs,
    parent,
    matches: (selector: string) => selector.split(',').map((s) => s.trim()).some((s) => matchOne(self, s)),
    contains: (other: FakeEl | null) => {
      for (let n = other; n; n = n.parent) if (n === self) return true;
      return false;
    },
  };
  return self;
}
interface FakeEl {
  tagName: string;
  attrs: Record<string, string>;
  parent: FakeEl | null;
  matches(selector: string): boolean;
  contains(other: FakeEl | null): boolean;
}
function matchOne(e: FakeEl, selector: string): boolean {
  const m = selector.match(/^([a-z]*)(?:\[([a-z-]+)(?:="([^"]*)")?\])?$/);
  if (!m) return false;
  const [, tag, attr, value] = m;
  if (tag && e.tagName !== tag.toUpperCase()) return false;
  if (attr && !(attr in e.attrs)) return false;
  if (attr && value !== undefined && e.attrs[attr] !== value) return false;
  return true;
}

const pane = el('div');
const scroller = el('div', { tabindex: '0' }, pane);
const header = el('button', {}, scroller);
const summary = el('summary', {}, scroller);
const outside = el('button');
const body = el('body');

const may = (active: FakeEl | null) => composerMayTakeFocus(active as unknown as Element, pane as unknown as Element);

describe('composerMayTakeFocus', () => {
  test('a fold header that holds the focus keeps it', () => {
    expect(may(header)).toBe(false);
    expect(may(summary)).toBe(false);
  });

  test('a click on the transcript, or a focus outside the pane, still lands in the composer', () => {
    expect(may(scroller)).toBe(true);
    expect(may(body)).toBe(true);
    expect(may(null)).toBe(true);
    // The tab clicked to come here lives outside the pane.
    expect(may(outside)).toBe(true);
  });

  test('a name being typed keeps the focus, wherever its field is', () => {
    expect(may(el('input', { 'data-rename-field': '' }))).toBe(false);
  });

  test('while a menu or a dialog is open the keyboard is its own, wherever the browser left the focus', () => {
    const close = registerOpenPopover({ close: () => {}, trigger: () => null, nodes: () => [], exclusive: true });
    expect(may(body)).toBe(false);
    close();
    expect(may(body)).toBe(true);
    dialogs = [{ getClientRects: () => ({ length: 1 }), closest: () => null }];
    expect(may(body)).toBe(false);
  });

  test('a dialog that is hidden, or the fading copy of one just closed, holds nothing', () => {
    dialogs = [{ getClientRects: () => ({ length: 0 }), closest: () => null }, { getClientRects: () => ({ length: 1 }), closest: () => ({}) }];
    expect(may(body)).toBe(true);
  });

  test('the field a person is writing in keeps the focus, until a key or a press that leaves it', () => {
    const field = el('textarea');
    const key = (k: string, extra = {}) => heard.get('keydown')!({ key: k, target: field, ctrlKey: false, metaKey: false, ...extra });
    // Held and never touched: the chat of the split beside it can be given the focus.
    expect(may(field)).toBe(true);
    key('a');
    expect(may(field)).toBe(false);
    key('v', { metaKey: true });
    expect(may(field)).toBe(false);
    // A tab changed from the keyboard, while writing: that is where the person is going.
    key('Shift');
    key('2', { metaKey: true });
    expect(may(field)).toBe(true);
    heard.get('pointerdown')!({ target: field });
    expect(may(field)).toBe(false);
    heard.get('pointerdown')!({ target: outside });
    expect(may(field)).toBe(true);
  });
});
