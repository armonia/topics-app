/**
 * What is being written in a new tab, for as long as the tab lives
 * (NEWTAB-ARC-01, NEWTAB-ARC-02): a hidden pane can be unmounted, a reload
 * must not eat a prompt, and a tab taken to another window is read there. The
 * project chosen for it stays with it, or the same text would run in another
 * folder; so do the pictures, in memory only.
 *
 * It ends with the tab: `dropDraft` when it became something else,
 * `closeDraft` when it was closed. The last ten closed are kept apart for thirty
 * days, for the tab reopened.
 */
import { NEW_TAB_LABEL } from './browserTabLabel';
import { writeTypedText } from './typedTextStorage';

export interface PastedImage { dataUrl: string; mimeType: string }

const textKey = (paneId: string) => `new-tab-text:${paneId}`;
const projectKey = (paneId: string) => `new-tab-project:${paneId}`;
const CLOSED_KEY = 'new-tab-closed';
const CLOSED_MAX = 10;
/** How long the text of a closed tab waits for it to be reopened. */
export const CLOSED_KEPT_MS = 30 * 24 * 3_600_000;

function read(key: string): string | null {
  try { return localStorage.getItem(key); } catch { return null; }
}
function write(key: string, value: string | null): void {
  try {
    if (value === null) localStorage.removeItem(key);
    else writeTypedText(value.length, () => localStorage.setItem(key, value));
  } catch { /* storage denied: it lives as long as the page does */ }
}

interface ClosedDraft { id: string; text: string; project: string | null; at: number }
function closedDrafts(): ClosedDraft[] {
  try {
    const list = JSON.parse(read(CLOSED_KEY) ?? '[]') as ClosedDraft[];
    return list.filter((d) => Date.now() - d.at < CLOSED_KEPT_MS);
  } catch { return []; }
}
function writeClosed(list: ClosedDraft[]): void {
  const next = list.length > 0 ? JSON.stringify(list) : null;
  if (next !== read(CLOSED_KEY)) write(CLOSED_KEY, next);
}
function forgetClosed(paneId: string): void {
  writeClosed(closedDrafts().filter((d) => d.id !== paneId));
}
/** The ones whose time is up leave the disk too, once per load of the app. */
export function forgetOldClosed(): void {
  writeClosed(closedDrafts());
}
forgetOldClosed();

/** The tab is gone, here or on another device. */
export function closeDraft(paneId: string, at = Date.now()): void {
  const text = read(textKey(paneId));
  if (text) {
    const draft = { id: paneId, text, project: read(projectKey(paneId)), at };
    writeClosed([...closedDrafts().filter((d) => d.id !== paneId), draft].slice(-CLOSED_MAX));
  }
  write(textKey(paneId), null);
  write(projectKey(paneId), null);
}

const kept = (paneId: string, key: string, of: (d: ClosedDraft) => string | null): string | null => {
  const own = read(key);
  if (own !== null) return own;
  const closed = closedDrafts().find((d) => d.id === paneId);
  return closed ? of(closed) : null;
};

export function keptText(paneId: string | undefined): string {
  return (paneId && kept(paneId, textKey(paneId), (d) => d.text)) || '';
}
export function keepText(paneId: string | undefined, text: string): void {
  if (!paneId) return;
  // Reopened and written in again: it is an open tab's text from here on.
  const closed = closedDrafts().find((d) => d.id === paneId);
  if (closed) {
    if (closed.project !== null && read(projectKey(paneId)) === null) write(projectKey(paneId), closed.project);
    forgetClosed(paneId);
  }
  write(textKey(paneId), text || null);
}

/** The project chosen by hand in this tab; `own` when none was. */
export function keptProject(paneId: string | undefined, own: string | undefined): string | undefined {
  const chosen = paneId ? kept(paneId, projectKey(paneId), (d) => d.project) : null;
  // The empty string is a choice too: no project.
  return chosen === null ? own : chosen || undefined;
}
export function keepProject(paneId: string | undefined, path: string | undefined): void {
  if (paneId) write(projectKey(paneId), path ?? '');
}

const images = new Map<string, readonly PastedImage[]>();

export function keptImages(paneId: string | undefined): readonly PastedImage[] {
  return (paneId && images.get(paneId)) || [];
}
/** A new tab nobody has used: no page, no name, nothing written or pasted in it. */
export function isUnusedNewTab(pane: { id: string; type: string; title?: string; url?: string }): boolean {
  return pane.type === 'browser' && (!pane.url || pane.url === 'about:blank') && (!pane.title || pane.title === NEW_TAB_LABEL)
    && !keptText(pane.id).trim() && keptImages(pane.id).length === 0;
}
export function keepImages(paneId: string | undefined, list: readonly PastedImage[]): void {
  if (!paneId) return;
  if (list.length > 0) images.set(paneId, list);
  else images.delete(paneId);
}

/** The tab became something else: nothing of it is left behind. */
export function dropDraft(paneId: string | undefined): void {
  if (!paneId) return;
  write(textKey(paneId), null);
  write(projectKey(paneId), null);
  forgetClosed(paneId);
  images.delete(paneId);
}

let cleared: string | null = null;

/** The text Escape took away, for undo in this tab or in the next one: of this
 *  window alone, and gone with it. */
export function noteCleared(text: string): void {
  if (text.trim()) cleared = text;
}
/** That text, once. */
export function takeCleared(): string | null {
  const text = cleared;
  cleared = null;
  return text;
}

/** What was done in the field that waited for the page, for the page to go on. */
export interface WaitedInput {
  text: string;
  start: number;
  end: number;
  direction: 'forward' | 'backward' | 'none';
  scroll: number;
  /** The caret was taken to another field meanwhile: it stays there. */
  elsewhere: boolean;
  /** Enter already pressed: on the first row, or straight to the chat. */
  enter?: 'first' | 'chat';
  /** Pasted and not read yet: the page reads them. */
  pictures: readonly File[];
}

let left: { paneId: string | undefined; input: WaitedInput } | null = null;

/** One at a time: the page that reads it is drawn in the same commit. */
export function leaveForPage(paneId: string | undefined, input: WaitedInput): void {
  left = { paneId, input };
}
export function leftForPage(paneId: string | undefined): WaitedInput | null {
  return left && left.paneId === paneId ? left.input : null;
}
export function forgetLeft(): void {
  left = null;
}

export const isEditable = (el: Element | null): boolean =>
  !!el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || (el as HTMLElement).isContentEditable);

export const picturesOf = (data: DataTransfer): File[] => [...data.files].filter((f) => f.type.startsWith('image/'));

export function readImage(file: File): Promise<PastedImage> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve({ dataUrl: String(reader.result), mimeType: file.type });
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
}
