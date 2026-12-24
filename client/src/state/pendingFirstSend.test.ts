/**
 * The first message of a chat, while it is on its way and when it is refused.
 *
 * @covers NEWTAB-ARC-05
 */
import { beforeEach, expect, test } from 'bun:test';

const m = new Map<string, string>();
Object.defineProperty(globalThis, 'localStorage', {
  value: { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), removeItem: (k: string) => void m.delete(k) },
  configurable: true, writable: true,
});
const { clearPendingFirstSend, returnFirstSend, savePendingFirstSend, takePendingFirstSend } = await import('./pendingFirstSend');
const { draftTextKey, isDraftPaneEmpty, setDraftDirty } = await import('./draftPane');

beforeEach(() => m.clear());

test('a message on its way is not given to the field, and its chat is not an empty one', () => {
  savePendingFirstSend('draft:1', 'ciao');
  setDraftDirty('draft:1', false); // the pane drew an empty field
  expect(takePendingFirstSend('draft:1')).toBe('');
  expect(isDraftPaneEmpty('draft:1')).toBe(false);
  expect(m.get('first-send:draft:1'), 'still on disk for a restart').toBe('ciao');
  clearPendingFirstSend('draft:1');
});
test('refused: the text is under the key the field is drawn from, before anyone listens', () => {
  savePendingFirstSend('draft:2', 'ciao');
  returnFirstSend('draft:2', 'ciao');
  expect(m.get(draftTextKey('draft:2'))).toBe('ciao');
  expect(m.has('first-send:draft:2')).toBe(false);
  expect(isDraftPaneEmpty('draft:2')).toBe(false);
});
test('something else written meanwhile: the two texts together, the first one first', () => {
  savePendingFirstSend('draft:4', 'ciao');
  m.set(draftTextKey('draft:4'), 'e poi');
  returnFirstSend('draft:4', 'ciao');
  expect(m.get(draftTextKey('draft:4'))).toBe('ciao\n\ne poi');
});
test('left by a restart, it is given back once', () => {
  m.set('first-send:draft:3', 'ciao');
  expect(takePendingFirstSend('draft:3')).toBe('ciao');
  expect(takePendingFirstSend('draft:3')).toBe('');
});
