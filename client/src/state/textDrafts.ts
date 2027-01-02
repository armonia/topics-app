/**
 * The shared store of field drafts, over the composer's (`chatDraft.ts`): one
 * entry per field key, so the same field shown in two places is one text.
 * The memory map is the truth of this window (a refused write must not eat what
 * is being typed); `localStorage` is what survives a restart.
 *
 * A draft nobody touched for `MAX_AGE_MS` is dropped when the app starts.
 *
 * NEVER use it for passwords, codes, tokens or keys.
 */
import { readStoredDraft, writeStoredDraft } from '../components/Chat/chatDraft';
import type { OpenQuestion } from '../types';

const PREFIX = 'draft:field:';
const QUESTION = 'question:';
/** Questions of a board card: outside `QUESTION`, the server's list of chat questions does not know them. */
const CARD_QUESTION = 'card-question:';
/** When each draft was last written. */
const AT = 'draft:field-at:';
/** The saved value each draft started from. */
const BASE = 'draft:field-base:';
const bases = new Map<string, string | null>();
const MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

const cache = new Map<string, string | null>();
const listeners = new Set<() => void>();

const notify = (): void => { for (const l of listeners) l(); };

export function subscribeDrafts(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function getFieldDraft(key: string): string | null {
  if (!cache.has(key)) cache.set(key, readStoredDraft(PREFIX + key));
  return cache.get(key) ?? null;
}

export function getDraftBase(key: string): string | null {
  if (!bases.has(key)) bases.set(key, readStoredDraft(BASE + key));
  return bases.get(key) ?? null;
}

/** The person saw `base` and keeps the draft over it. */
export function setDraftBase(key: string, base: string | null): void {
  if (getDraftBase(key) === base) return;
  bases.set(key, base);
  writeStoredDraft(BASE + key, base);
  notify();
}

/**
 * `from`: the saved value in front of the person, kept by the first write only.
 * `memoryOnly`: the text is a secret, shared by this window and never written.
 */
export function setFieldDraft(key: string, text: string | null, from?: string, memoryOnly = false): void {
  if (getFieldDraft(key) === text) return;
  if (text === null) setDraftBase(key, null);
  else if (from !== undefined && getDraftBase(key) === null) setDraftBase(key, from);
  cache.set(key, text);
  const kept = memoryOnly ? null : text;
  writeStoredDraft(PREFIX + key, kept);
  writeStoredDraft(AT + key, kept === null ? null : String(Date.now()));
  notify();
}

/**
 * The server confirmed what was sent: drop the draft. With `sent`, only if the
 * text is still that one (what was typed while the request was in flight stays).
 */
export function clearFieldDraft(key: string, sent?: string): void {
  if (sent !== undefined && getFieldDraft(key)?.trim() !== sent.trim()) {
    // Typed on while it was being written: what was sent is the saved value now.
    if (getDraftBase(key) !== null) setDraftBase(key, sent);
    return;
  }
  setFieldDraft(key, null);
}

export const questionDraftKey = (q: Pick<OpenQuestion, 'id' | 'topicId'>): string =>
  q.topicId ? `${QUESTION}${q.topicId}:${q.id}` : `${CARD_QUESTION}${q.id}`;

/**
 * A server list of open questions (of one chat, or of all with `topicId` null):
 * a draft whose question is not in it was answered or withdrawn, and goes.
 */
export function pruneQuestionDrafts(open: readonly Pick<OpenQuestion, 'id' | 'topicId'>[], topicId: string | null): void {
  const keep = new Set(open.map(questionDraftKey));
  const scope = topicId === null ? QUESTION : `${QUESTION}${topicId}:`;
  for (const key of fieldDraftKeys(scope)) {
    if (!keep.has(key)) setFieldDraft(key, null);
  }
}

/** Drop the drafts left alone too long; one with no date gets today's. */
export function expireOldDrafts(now = Date.now()): void {
  for (const key of fieldDraftKeys('')) {
    const at = Number(readStoredDraft(AT + key));
    if (!at) writeStoredDraft(AT + key, String(now));
    else if (now - at > MAX_AGE_MS) setFieldDraft(key, null);
  }
}

/** Every key with a draft that starts with `prefix`. */
export function fieldDraftKeys(prefix: string): string[] {
  const keys = new Set(cache.keys());
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k?.startsWith(PREFIX)) keys.add(k.slice(PREFIX.length));
    }
  } catch { /* no storage: only the memory map */ }
  return [...keys].filter((key) => key.startsWith(prefix) && getFieldDraft(key) !== null);
}

if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  expireOldDrafts();
  // Another window of this device wrote: read again.
  window.addEventListener('storage', (e) => {
    if (e.key === null) { cache.clear(); bases.clear(); }
    else if (e.key.startsWith(PREFIX)) cache.delete(e.key.slice(PREFIX.length));
    else if (e.key.startsWith(BASE)) bases.delete(e.key.slice(BASE.length));
    else return;
    notify();
  });
}

/** @internal Tests only. */
export function __resetTextDrafts(): void {
  cache.clear();
  bases.clear();
}
