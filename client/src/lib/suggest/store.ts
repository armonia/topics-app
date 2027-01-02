/**
 * Where a review is kept (FILE-32): on this device at every change, and on the
 * server (`ui-state`) so another device finds it and a cleared browser does not
 * lose it. The text it started from travels inside, so it is never lost.
 */
import { onDraftFlush, uiPut, uiRead } from '../boardDraftsIO';
import { writeTypedText } from '../typedTextStorage';
import type { Note } from './corrections';

export interface Review {
  original: string;
  text: string;
  notes: Note[];
  /** The note being written, kept as it is typed. */
  pending?: Note | null;
  sentAt?: number | null;
  updatedAt: number;
}

/** `saved`: on the server. `local`: only on this device. `failed`: nowhere but on screen. */
export type SaveState = 'saving' | 'saved' | 'local' | 'failed';

const SAVE_AFTER_MS = 500;
const RETRY_MS = 3000;

function hash(s: string): string {
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0;
  return (h >>> 0).toString(36);
}

export const reviewKeyOfFile = (path: string) => `suggest-file-${hash(path)}-${path.length}`;
export const reviewKeyOfBlock = (sessionKey: string, text: string) => `suggest-chat-${hash(sessionKey)}-${hash(text)}-${text.length}`;

const plain = (s: string) => s.replace(/\r\n?/g, '\n');
export const freshReview = (text: string): Review => ({ original: plain(text), text: plain(text), notes: [], updatedAt: 0 });
/** The notes, the one still being written among them: words typed are never left behind. */
export function allNotes({ notes, pending }: Pick<Review, 'notes' | 'pending'>): Note[] {
  const note = pending?.note.trim();
  return note ? [...notes, { ...pending!, note }] : notes;
}
export const hasSuggestions = (r: Review) => r.text !== r.original || allNotes(r).length > 0;

function readLocal(key: string): Review | null {
  try {
    const r = JSON.parse(localStorage.getItem(key) ?? 'null') as Review | null;
    return r && typeof r.original === 'string' && typeof r.text === 'string' ? r : null;
  } catch {
    return null;
  }
}

/**
 * The review to open for `current`, the text as it is now where it was read.
 * `null`: nothing on this device and the server did not answer, so opening a
 * blank one could later write over what another device left.
 */
export async function loadReview(key: string, current: string): Promise<Review | null> {
  const local = readLocal(key);
  const server = await uiRead<Review>(key);
  if (!local && !server.ok) return null;
  const remote = server.ok ? server.value : null;
  const kept = remote && (!local || remote.updatedAt > local.updatedAt) ? remote : local;
  // The text moved on since, and nothing here is waiting to be sent: start from the new one.
  if (!kept || (kept.original !== plain(current) && (!hasSuggestions(kept) || kept.sentAt))) return freshReview(current);
  return { ...kept, notes: kept.notes ?? [] };
}

type Saver = ReturnType<typeof newSaver>;
const savers = new Map<string, Saver>();

/**
 * The one writer of a review, kept after its screen closes: a text opened again
 * must not find a second writer still retrying what the first one could not send.
 */
export function saverFor(key: string): Saver {
  let saver = savers.get(key);
  if (!saver) savers.set(key, (saver = newSaver(key)));
  return saver;
}

function newSaver(key: string) {
  let value: Review | null = null;
  /** The last one written, sent or not. */
  let latest: Review | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let onDevice = true;
  let state: SaveState = 'saved';
  const listeners = new Set<(state: SaveState) => void>();
  const report = (next: SaveState) => {
    state = next;
    listeners.forEach((hear) => hear(next));
  };

  const send = async (leaving = false) => {
    if (timer) clearTimeout(timer);
    timer = null;
    const sending = value;
    if (!sending) return;
    const ok = await uiPut(key, sending, leaving);
    if (value !== sending) return;
    if (ok) { value = null; report('saved'); return; }
    report(onDevice ? 'local' : 'failed');
    timer ??= setTimeout(() => { void send(); }, RETRY_MS);
  };
  onDraftFlush((leaving) => { if (value) void send(leaving); });

  const save = (review: Review) => {
    value = latest = review;
    const raw = JSON.stringify(review);
    try {
      writeTypedText(raw.length, () => localStorage.setItem(key, raw));
      onDevice = true;
    } catch {
      onDevice = false;
    }
    report('saving');
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => { void send(); }, SAVE_AFTER_MS);
  };

  return {
    /** `hear` gets how far the last change got, starting from now. */
    listen(hear: (state: SaveState) => void) {
      listeners.add(hear);
      hear(state);
      return () => { listeners.delete(hear); };
    },
    save,
    /**
     * The chat did not take the delivery of `sentAt`: its mark goes. The answer
     * can come after the text was opened again and written in: that one stays.
     */
    unsend(sentAt: number) {
      if (latest?.sentAt === sentAt) save({ ...latest, sentAt: null, updatedAt: Date.now() });
    },
    flush: () => send(),
  };
}
