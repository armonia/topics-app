import { beforeEach, describe, expect, test } from 'bun:test';
import {
  findEmptyDraftPane, findEmptyFreshChat, forgetDraft, isDraftDisposable, isFreshChat, isFreshChatDisposable,
  registerFreshChat, resetFreshChatsForTest, setDraftDirty, unregisterFreshChat,
} from './draftPane';

beforeEach(() => resetFreshChatsForTest());

describe('draft: empty means disposable, touched or not', () => {
  test('an empty draft is disposable', () => {
    setDraftDirty('draft:a', false);
    expect(isDraftDisposable('draft:a')).toBe(true);
  });
  test('a draft with text or attachments is not', () => {
    setDraftDirty('draft:a', true);
    expect(isDraftDisposable('draft:a')).toBe(false);
    expect(findEmptyDraftPane(['draft:a'])).toBeNull();
    forgetDraft('draft:a');
  });
  test('only drafts qualify', () => {
    setDraftDirty('t1', false);
    expect(isDraftDisposable('t1')).toBe(false);
  });
});

describe('fresh project chat follows the same rule', () => {
  test('registered + empty + still named New Chat = disposable', () => {
    registerFreshChat('t1', '/p');
    setDraftDirty('t1', false);
    expect(isFreshChatDisposable('t1', 'New Chat')).toBe(true);
    expect(findEmptyFreshChat({ t1: { name: 'New Chat' } })).toBe('t1');
  });
  test('typed text keeps it', () => {
    registerFreshChat('t1', '/p');
    setDraftDirty('t1', true);
    expect(isFreshChatDisposable('t1', 'New Chat')).toBe(false);
    expect(findEmptyFreshChat({ t1: { name: 'New Chat' } })).toBeNull();
  });
  test('renamed or archived topics are never picked', () => {
    registerFreshChat('t1', '/p');
    setDraftDirty('t1', false);
    expect(isFreshChatDisposable('t1', 'Fix login')).toBe(false);
    expect(findEmptyFreshChat({ t1: { name: 'New Chat', archived: true } })).toBeNull();
  });
  test('unregistered (first message) is not a candidate', () => {
    registerFreshChat('t1', '/p');
    unregisterFreshChat('t1');
    expect(isFreshChat('t1')).toBe(false);
    expect(isFreshChatDisposable('t1', 'New Chat')).toBe(false);
  });
});
