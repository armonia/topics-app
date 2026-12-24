/**
 * What is being written in a new tab, for as long as the window lives
 * (NEWTAB-ARC-01, NEWTAB-ARC-02): a hidden pane can be unmounted and a reload
 * must not eat a prompt. The project chosen for it stays with it, or the same
 * text would run in another folder; so do the pictures, in memory only.
 */
import type { PastedImage } from './newTabLaunch';

const textKey = (paneId: string) => `new-tab-text:${paneId}`;
const projectKey = (paneId: string) => `new-tab-project:${paneId}`;
const CLEARED_KEY = 'new-tab-cleared';

function read(key: string): string | null {
  try { return sessionStorage.getItem(key); } catch { return null; }
}
function write(key: string, value: string | null): void {
  try {
    if (value === null) sessionStorage.removeItem(key);
    else sessionStorage.setItem(key, value);
  } catch { /* storage denied: it lives as long as the page does */ }
}

export function keptText(paneId: string | undefined): string {
  return (paneId && read(textKey(paneId))) || '';
}
export function keepText(paneId: string | undefined, text: string): void {
  if (paneId) write(textKey(paneId), text || null);
}

/** The project chosen by hand in this tab; `own` when none was. */
export function keptProject(paneId: string | undefined, own: string | undefined): string | undefined {
  const kept = paneId ? read(projectKey(paneId)) : null;
  // The empty string is a choice too: no project.
  return kept === null ? own : kept || undefined;
}
export function keepProject(paneId: string | undefined, path: string | undefined): void {
  if (paneId) write(projectKey(paneId), path ?? '');
}

const images = new Map<string, readonly PastedImage[]>();

export function keptImages(paneId: string | undefined): readonly PastedImage[] {
  return (paneId && images.get(paneId)) || [];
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
  images.delete(paneId);
}

let cleared: string | null = null;

/** The text Escape took away, for undo in this tab or in the next one. */
export function noteCleared(text: string): void {
  if (!text.trim()) return;
  cleared = text;
  write(CLEARED_KEY, text);
}
/** That text, once. */
export function takeCleared(): string | null {
  const text = cleared ?? read(CLEARED_KEY);
  cleared = null;
  write(CLEARED_KEY, null);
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
