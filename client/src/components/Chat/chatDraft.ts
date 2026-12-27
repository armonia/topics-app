/**
 * Typed-but-not-sent text in `localStorage`: the composer's (`draft:<topicId>`)
 * and every other free-text field's (`draft:field:<key>`, see
 * `hooks/useTextDraft.ts`). A `setItem`/`removeItem` that throws (private mode,
 * a full quota) would drop what was typed with no trace, so the write keeps
 * that failure visible instead of swallowing it silently.
 */
import { writeTypedText } from '@/lib/typedTextStorage';

let warnedOnce = false;

/** @internal Reset between tests; production never calls this. */
export function __resetDraftWarnOnce(): void {
  warnedOnce = false;
}

export function readDraft(key: string): string {
  return readStoredDraft(key) ?? '';
}

/** Like `readDraft`, but tells an emptied text (`''`) from no draft (`null`). */
export function readStoredDraft(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

/** `null` removes the draft; any string, the empty one included, is kept. */
export function writeStoredDraft(key: string, text: string | null): void {
  try {
    if (text === null) localStorage.removeItem(key);
    else writeTypedText(text.length, () => localStorage.setItem(key, text));
  } catch (e) {
    if (warnedOnce) return;
    warnedOnce = true;
    console.warn('[ChatPane] draft could not be saved to localStorage, it will not survive a topic switch or reload', e);
  }
}

export function saveDraft(key: string, message: string): void {
  writeStoredDraft(key, message || null);
}
