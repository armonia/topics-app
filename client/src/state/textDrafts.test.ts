/**
 * The store behind every field draft: what survives a restart, and what a
 * confirmed send is allowed to remove.
 *
 * @covers TDRAFT-01
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { __resetTextDrafts, clearFieldDraft, expireOldDrafts, getFieldDraft, setFieldDraft } from './textDrafts';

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
  __resetTextDrafts();
  if (before) Object.defineProperty(globalThis, 'localStorage', before);
  else delete (globalThis as { localStorage?: Storage }).localStorage;
});

describe('field drafts', () => {
  test('a sentence is read back after a restart', () => {
    setFieldDraft('task:t1:reply', 'half a sentence');
    __resetTextDrafts(); // the memory of the window is gone, the disk is not
    expect(getFieldDraft('task:t1:reply')).toBe('half a sentence');
  });

  test('a confirmed send removes what was sent, not what was typed meanwhile', () => {
    setFieldDraft('task:t2:reply', 'first, and more typed while sending');
    clearFieldDraft('task:t2:reply', 'first');
    expect(getFieldDraft('task:t2:reply')).toBe('first, and more typed while sending');
    clearFieldDraft('task:t2:reply', 'first, and more typed while sending ');
    __resetTextDrafts();
    expect(getFieldDraft('task:t2:reply')).toBeNull();
  });
});

describe('old drafts', () => {
  test('a draft left alone for more than 30 days goes, a recent one stays', () => {
    setFieldDraft('expire:old', 'long ago');
    setFieldDraft('expire:new', 'yesterday');
    const day = 24 * 60 * 60 * 1000;
    disk.set('draft:field-at:expire:old', String(Date.now() - 31 * day));
    disk.set('draft:field-at:expire:new', String(Date.now() - day));
    expireOldDrafts();
    expect(getFieldDraft('expire:old')).toBeNull();
    expect(getFieldDraft('expire:new')).toBe('yesterday');
  });
});
