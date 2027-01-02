/**
 * The text typed in a file and not saved yet: the ONE place it is kept (WINDOW-08).
 *
 * Every editor that can write a file writes here at every change, at once and
 * with no timer. So whoever moves or closes a tab, a project or a window has
 * nothing to warn and nothing to know, and a window that dies without a word
 * loses nothing. A timer was the hole: a save could not call back a write that
 * was still to come, and a close came before it.
 *
 * An entry belongs to the editor that wrote it. Another one that opens the same
 * file takes it over only when its owner is gone: it closed (it let go of it),
 * or nobody answers for it any more (its window died). Reading takes nothing
 * away. An entry ends in two ways only: saved, or thrown away by the person.
 *
 * The text of a file that may hold keys is never written on the device. It stays
 * in the memory of its window, where closing the tab does not lose it, and the
 * browser asks before that window goes.
 */
import { mayHoldKeys } from '../../../shared/secret-names';
import { generateUUID } from '../utils/uuid';
import { writeTypedText } from './typedTextStorage';

const PREFIX = 'unsaved-text:';
const CHANGED_HERE = 'topics:unsaved-text';
const CHANNEL = 'unsaved-text';
/** Only for a page without Web Locks (plain http from another device). One that is
 *  stuck longer still has its text in memory and writes it again. */
const ANSWER_MS = 2000;

export interface UnsavedEntry {
  /** The real path: two links to one file are one file. */
  file: string;
  /** The path it was opened by. */
  openAs: string;
  /** What the file held when the typing started. */
  base: string;
  text: string;
  /** The surface it was typed in, `null` for a file tab. */
  place: string | null;
  owner: string;
  /** Its editor closed: free for the next one. */
  free: boolean;
  at: number;
  /** What the file says holds a key, though its name does not tell. */
  secret?: boolean;
}

/** The editor turns CRLF into LF: that alone is not an edit. */
const sameText = (a: string, b: string) => a === b || a.replace(/\r\n?/g, '\n') === b.replace(/\r\n?/g, '\n');

const keyOf = (owner: string, openAs: string) => `${PREFIX}${owner}:${openAs}`;

function parse(raw: string | null): UnsavedEntry | null {
  if (!raw) return null;
  try {
    const e = JSON.parse(raw) as UnsavedEntry;
    return typeof e?.file === 'string' && typeof e.text === 'string' && typeof e.base === 'string' && typeof e.owner === 'string' && typeof e.openAs === 'string' ? e : null;
  } catch {
    return null;
  }
}

/** Never on the device: the entries of files that may hold keys. */
const onlyHere = new Map<string, UnsavedEntry>();
const askFirst = (e: Event) => e.preventDefault();
const entryAt = (key: string) => onlyHere.get(key) ?? parse(localStorage.getItem(key));

function allEntries(): UnsavedEntry[] {
  const out: UnsavedEntry[] = [...onlyHere.values()];
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (!key?.startsWith(PREFIX)) continue;
      const entry = parse(localStorage.getItem(key));
      if (entry) out.push(entry);
    }
  } catch { /* storage denied: nothing was kept */ }
  return out.sort((a, b) => b.at - a.at);
}

const told = () => { if (typeof window !== 'undefined') window.dispatchEvent(new Event(CHANGED_HERE)); };

function put(entry: UnsavedEntry): boolean {
  const key = keyOf(entry.owner, entry.openAs);
  if (entry.secret || mayHoldKeys(entry.file) || mayHoldKeys(entry.openAs)) {
    onlyHere.set(key, entry);
    window.addEventListener('beforeunload', askFirst);
    // A copy an earlier version left on the device.
    try { localStorage.removeItem(key); } catch { /* storage denied: no copy */ }
    return true;
  }
  const value = JSON.stringify(entry);
  try {
    localStorage.setItem(key, value);
  } catch {
    // Full. The copies of files kept for a faster opening are worth less.
    try {
      localStorage.removeItem('file-content-cache');
      writeTypedText(value.length, () => localStorage.setItem(key, value));
    } catch {
      return false;
    }
  }
  return true;
}

function drop(owner: string, openAs: string): void {
  if (onlyHere.delete(keyOf(owner, openAs)) && onlyHere.size === 0) window.removeEventListener('beforeunload', askFirst);
  try { localStorage.removeItem(keyOf(owner, openAs)); } catch { /* nothing was kept */ }
}

// ── Who is alive ────────────────────────────────────────────────────────────

// An editor holds a lock for as long as it is open, and the browser lets go of it
// when its window dies. Asking and waiting for an answer took a slow window for a
// dead one: its text was taken half typed, and stayed in two copies.
const locks = () => (typeof navigator === 'undefined' ? undefined : navigator.locks);
const livingHere = new Set<string>();

/** Alive from now on. Returns how to end it. */
function live(owner: string): () => void {
  let end = () => {};
  const ended = new Promise<void>((done) => { end = done; });
  livingHere.add(owner);
  locks()?.request(PREFIX + owner, () => ended).catch(() => { /* the page is going */ });
  return () => {
    livingHere.delete(owner);
    end();
  };
}

const channel = typeof BroadcastChannel === 'undefined' ? null : new BroadcastChannel(CHANNEL);
const waitingFor = new Map<string, Set<() => void>>();
channel?.addEventListener('message', (e: MessageEvent<{ ask?: string; alive?: string }>) => {
  const { ask, alive } = e.data ?? {};
  if (ask && livingHere.has(ask)) channel.postMessage({ alive: ask });
  if (alive) waitingFor.get(alive)?.forEach((answer) => answer());
});

async function isAlive(owner: string): Promise<boolean> {
  if (livingHere.has(owner)) return true;
  const held = locks();
  // Shared: two that ask at once must not take each other for the owner.
  if (held) return held.request(PREFIX + owner, { mode: 'shared', ifAvailable: true }, (lock) => lock === null);
  if (!channel) return false;
  return new Promise((done) => {
    const waiters = waitingFor.get(owner) ?? new Set();
    waitingFor.set(owner, waiters);
    const end = (alive: boolean) => {
      clearTimeout(timer);
      waiters.delete(answer);
      if (waiters.size === 0) waitingFor.delete(owner);
      done(alive);
    };
    const answer = () => end(true);
    const timer = setTimeout(() => end(false), ANSWER_MS);
    waiters.add(answer);
    channel.postMessage({ ask: owner });
  });
}

const canBeTaken = async (e: UnsavedEntry) => e.free || !(await isAlive(e.owner));

// ── What an editor does ─────────────────────────────────────────────────────

export interface UnsavedText {
  /** The editor is on screen. Returns what to do when it goes. */
  hold(): () => void;
  /** This text is in the editor. The same as the file: nothing is unsaved.
   *  `false`: there is no room to keep it, only a save makes it safe. */
  typed(file: string, openAs: string, base: string, text: string, secret?: boolean): boolean;
  /** The file holds `text` now. What was typed after it stays unsaved. */
  saved(openAs: string, text: string): void;
  /** A save on its way, `text` is what it writes. Until it ends nobody else gets
   *  the entry, even if the editor goes: another window would open again, half
   *  written, a text that is being saved. */
  saving(openAs: string, text: string, write: () => Promise<boolean>): Promise<boolean>;
  /** Thrown away by the person. */
  settle(openAs: string): void;
  /** The editor shows another file: this one is free for whoever opens it. */
  letGo(openAs: string): void;
  /** What was left unsaved of this file and has no owner any more, now ours.
   *  `ownPlace`: only what was typed in this same surface. */
  takeOver(file: string, openAs: string, ownPlace?: boolean): Promise<UnsavedEntry | null>;
  /** The files left unsaved in this surface, by an editor that is gone. */
  leftHere(): Promise<UnsavedEntry[]>;
  /** Does this editor hold text not saved? */
  pending(): boolean;
  /** `pending` may have changed. */
  onPending(tell: () => void): () => void;
  /** Something may be free now: let go of, here or in another window, or left
   *  by a window that died. */
  onFreed(tell: () => void): () => void;
}

/** Is there text not saved for this path, whoever has it? */
export const hasUnsavedText = (openAs: string) => allEntries().some((e) => e.openAs === openAs);

export function createUnsavedText(place: string | null = null): UnsavedText {
  const owner = generateUUID();
  const mine = new Map<string, UnsavedEntry>();
  const watchers = new Set<() => void>();
  /** Saves on their way, and the entries their editor let go of meanwhile. */
  const busy = new Map<string, Promise<boolean>>();
  const leaving = new Set<string>();
  const keep = (openAs: string, entry: UnsavedEntry) => {
    const first = mine.size === 0;
    mine.set(openAs, entry);
    if (first) watchers.forEach((tell) => tell());
  };
  const forget = (openAs: string) => {
    if (mine.delete(openAs) && mine.size === 0) watchers.forEach((tell) => tell());
  };
  const stored = (openAs: string) => entryAt(keyOf(owner, openAs));

  const free = (entry: UnsavedEntry) => {
    put({ ...entry, free: true });
    forget(entry.openAs);
  };
  const settle = (openAs: string) => {
    forget(openAs);
    drop(owner, openAs);
  };

  return {
    hold() {
      const end = live(owner);
      // A window stuck for longer than another one waits finds its entry gone:
      // the text is still here, so it goes back.
      const onStorage = (e: StorageEvent) => {
        if (e.newValue !== null || !e.key) return;
        for (const entry of mine.values()) if (keyOf(owner, entry.openAs) === e.key) put(entry);
      };
      window.addEventListener('storage', onStorage);
      return () => {
        window.removeEventListener('storage', onStorage);
        for (const entry of [...mine.values()]) {
          if (busy.has(entry.openAs)) leaving.add(entry.openAs);
          else free(entry);
        }
        // Alive until the last save has ended.
        if (busy.size > 0) void Promise.all(busy.values()).then(() => { end(); told(); });
        else { end(); told(); }
      };
    },
    typed(file, openAs, base, text, secret) {
      if (sameText(text, base)) { settle(openAs); return true; }
      const entry: UnsavedEntry = { file, openAs, base, text, place, owner, free: false, at: Date.now(), secret };
      keep(openAs, entry);
      return put(entry);
    },
    saved(openAs, text) {
      // From the store and not from memory: the editor may have let go of it
      // while the save was on its way.
      const entry = mine.get(openAs) ?? stored(openAs);
      if (!entry) return;
      if (entry.text === text) { settle(openAs); return; }
      const next = { ...entry, base: text };
      if (mine.has(openAs)) keep(openAs, next);
      put(next);
    },
    saving(openAs, text, write) {
      const sent = mine.get(openAs)?.text;
      const work = (async () => {
        const saved = await write().catch(() => false);
        busy.delete(openAs);
        const entry = mine.get(openAs);
        if (saved && entry) {
          if (entry.text === sent) settle(openAs);
          else { const next = { ...entry, base: text }; keep(openAs, next); put(next); }
        }
        const left = mine.get(openAs);
        if (leaving.delete(openAs) && left) { free(left); told(); }
        return saved;
      })();
      busy.set(openAs, work);
      return work;
    },
    settle,
    letGo(openAs) {
      if (busy.has(openAs)) { leaving.add(openAs); return; }
      const entry = mine.get(openAs);
      if (entry) { free(entry); told(); }
    },
    async takeOver(file, openAs, ownPlace = false) {
      // What is typed here comes first, also when it was typed while we asked.
      const typedHere = () => {
        const own = mine.get(openAs);
        // Typed before the reading said the real path.
        if (own && own.file !== file) { own.file = file; put(own); }
        return own;
      };
      const own = typedHere();
      if (own) return own;
      for (const found of allEntries()) {
        if (found.file !== file || (ownPlace && found.place !== place) || !(await canBeTaken(found))) continue;
        const meanwhile = typedHere();
        if (meanwhile) return meanwhile;
        // Read again: its owner may have written, or saved, while we asked.
        const entry = entryAt(keyOf(found.owner, found.openAs));
        // Gone while we asked: saved, or taken by another reading of this same
        // editor. «Nothing left» would put the file on disk over the text it took.
        if (!entry) return this.takeOver(file, openAs, ownPlace);
        // Ours first, theirs after: at every moment one of the two is there.
        const ours: UnsavedEntry = { ...entry, openAs, place, owner, free: false };
        keep(openAs, ours);
        if (put(ours) && keyOf(entry.owner, entry.openAs) !== keyOf(owner, openAs)) drop(entry.owner, entry.openAs);
        return ours;
      }
      return typedHere() ?? null;
    },
    async leftHere() {
      const out: UnsavedEntry[] = [];
      for (const entry of allEntries()) {
        if (entry.place === place && entry.owner !== owner && await canBeTaken(entry)) out.push(entry);
      }
      return out;
    },
    pending: () => mine.size > 0,
    onPending(tell) {
      watchers.add(tell);
      return () => { watchers.delete(tell); };
    },
    onFreed(tell) {
      // A window can die without a word. The browser lets go of its lock then, and
      // hands it to whoever is in line: no clock, and nothing read meanwhile.
      const inLine = new Set<string>();
      const stop = new AbortController();
      const waitFor = (entry: UnsavedEntry | null) => {
        if (!entry || entry.free || entry.owner === owner || inLine.has(entry.owner)) return;
        inLine.add(entry.owner);
        locks()?.request(PREFIX + entry.owner, { mode: 'shared', signal: stop.signal }, () => {})
          .then(() => { if (!stop.signal.aborted) tell(); }, () => { /* no longer waiting */ });
      };
      const onStorage = (e: StorageEvent) => {
        if (!e.key?.startsWith(PREFIX)) return;
        const entry = parse(e.newValue);
        if (entry?.free) tell();
        else waitFor(entry);
      };
      // Without locks nobody says that a window died: coming back here is when to look.
      const onFocus = () => { if (!locks()) tell(); };
      window.addEventListener('storage', onStorage);
      window.addEventListener('focus', onFocus);
      window.addEventListener(CHANGED_HERE, tell);
      allEntries().forEach(waitFor);
      return () => {
        stop.abort();
        window.removeEventListener('storage', onStorage);
        window.removeEventListener('focus', onFocus);
        window.removeEventListener(CHANGED_HERE, tell);
      };
    },
  };
}
