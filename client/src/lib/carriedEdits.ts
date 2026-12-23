/**
 * Unsaved text of a file whose tab changes window (WINDOW-06).
 *
 * The two windows are two documents: the editor closes in one and opens in the
 * other, and what was typed and not saved existed only in the first. It is left
 * in this device's storage for the time of the move, and taken by whoever opens
 * the file next. A torn-off window leaves it there while it is edited, because
 * a window that closes runs nothing first.
 */
const PREFIX = 'carried-edit:';
const LEAVING_EVENT = 'topics:panes-leaving';

export function leaveEdit(path: string, text: string): void {
  try { localStorage.setItem(PREFIX + path, text); } catch { /* no room: the file is still open here */ }
}

export function dropEdit(path: string): void {
  try { localStorage.removeItem(PREFIX + path); } catch { /* nothing was left */ }
}

/** The text left for this file, once. */
export function takeEdit(path: string): string | null {
  try {
    const text = localStorage.getItem(PREFIX + path);
    if (text !== null) localStorage.removeItem(PREFIX + path);
    return text;
  } catch {
    return null;
  }
}

/** These tabs are about to open in another window. */
export function announceLeaving(paneIds: string[]): void {
  window.dispatchEvent(new CustomEvent<string[]>(LEAVING_EVENT, { detail: paneIds }));
}

export function onLeaving(paneId: string, leave: () => void): () => void {
  const listener = (e: Event) => { if ((e as CustomEvent<string[]>).detail.includes(paneId)) leave(); };
  window.addEventListener(LEAVING_EVENT, listener);
  return () => window.removeEventListener(LEAVING_EVENT, listener);
}
