/**
 * The composer's draft (`draft:<topicId>`) in `localStorage` — the only copy
 * of the text typed in a pane other than the focused one: `ChatPane` re-reads
 * it with `readDraft` on every topic switch, so a `setItem`/`removeItem` that
 * throws (private mode, a full quota) drops what was typed with no trace.
 * `saveDraft` keeps that failure visible instead of swallowing it silently.
 */
let warnedOnce = false;

/** @internal Reset between tests; production never calls this. */
export function __resetDraftWarnOnce(): void {
  warnedOnce = false;
}

/** The stored text, or `null` when nothing is stored: an emptied field and an untouched one differ. */
export function readStoredDraft(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

/** Writes (or, with `null`, removes) a draft. `false` when the storage refused it. */
export function storeDraft(key: string, value: string | null): boolean {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
    return true;
  } catch (e) {
    if (!warnedOnce) {
      warnedOnce = true;
      console.warn('[ChatPane] draft could not be saved to localStorage, it will not survive a topic switch or reload', e);
    }
    return false;
  }
}

export function readDraft(key: string): string {
  return readStoredDraft(key) || '';
}

export function saveDraft(key: string, message: string): void {
  storeDraft(key, message || null);
}
