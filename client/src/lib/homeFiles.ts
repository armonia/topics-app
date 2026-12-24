/**
 * The files of this computer, from the app that runs on it: the calls, the key
 * that opens them and the rules of the list (HOME-FILE-01..08).
 *
 * WHO MAY OPEN THEM IS THE SERVER'S DECISION. What this file knows about it only
 * chooses which page to draw: a client that lied here would get a refusal.
 */
import { useSyncExternalStore } from 'react';
import type { HomeAside, HomeEntry } from '../../../shared/home-files';
import { apiFetch, serverHttpBase } from './shell/net';
import type { GestureInit } from './shell/personGesture';
import { shellKind } from './shell';
import { saveDraftAttachments } from '../state/draftAttachments';
import { revealOffered } from './revealInFinder';

export type HomePlaceId = 'home' | 'desktop' | 'documents' | 'downloads' | 'pictures' | 'music' | 'videos';
interface HomePlace { id: HomePlaceId; path: string }

export interface HomeSession { grant: string; home: string; places: HomePlace[]; platform: string }

export class HomeFilesError extends Error {
  constructor(readonly code: string, readonly panel?: string) { super(code); }
}

export const codeOf = (error: unknown): string => (error instanceof HomeFilesError ? error.code : 'unreachable');

// ── The key ────────────────────────────────────────────────────────────────

const HEADER = 'X-Topics-Home-Files';
/** The window's own memory: it outlives a reload, not the window, and it is never written with the app's data. */
const KEY = 'topics:home-files';

function readSession(): HomeSession | null {
  try {
    const parsed: unknown = JSON.parse(sessionStorage.getItem(KEY) ?? 'null');
    return parsed && typeof parsed === 'object' && 'grant' in parsed ? parsed as HomeSession : null;
  } catch { return null; }
}

let session: HomeSession | null | undefined;
const watchers = new Set<() => void>();

export function currentHomeSession(): HomeSession | null {
  if (session === undefined) session = readSession();
  return session;
}

function setSession(next: HomeSession | null): void {
  session = next;
  try { if (next) sessionStorage.setItem(KEY, JSON.stringify(next)); else sessionStorage.removeItem(KEY); } catch { /* it lives in memory */ }
  for (const watcher of watchers) watcher();
}

export function useHomeSession(): HomeSession | null {
  return useSyncExternalStore((watcher) => { watchers.add(watcher); return () => { watchers.delete(watcher); }; }, currentHomeSession);
}

/** The desktop app on a server of the same machine: anywhere else the page says where to go instead. */
export const homeFilesHere = (): boolean => revealOffered(shellKind, serverHttpBase());

// ── The calls ──────────────────────────────────────────────────────────────

async function call(path: string, init: GestureInit = {}): Promise<Response> {
  const grant = currentHomeSession()?.grant;
  const res = await apiFetch(`/api/home-files/${path}`, {
    ...init,
    headers: {
      'X-Topics-Action-Origin': 'interface',
      ...(init.body ? { 'Content-Type': 'application/json' } : {}),
      ...(grant ? { [HEADER]: grant } : {}),
    },
  });
  if (res.ok) return res;
  const body = await res.json().catch(() => null) as { code?: string; panel?: string } | null;
  const code = body?.code ?? 'failed';
  // The server restarted, or nobody came back for hours: the page asks again.
  if (code === 'home_files_locked' && grant === currentHomeSession()?.grant) setSession(null);
  throw new HomeFilesError(code, body?.panel);
}

const post = async <T>(route: string, body: unknown, method = 'POST'): Promise<T> =>
  (await call(route, { method, body: JSON.stringify(body) })).json() as Promise<T>;
const at = (route: string, path: string, extra = ''): string => `${route}?path=${encodeURIComponent(path)}${extra}`;

interface TrashOutcome { done: { id: string; path: string; undoable: boolean }[]; failed: { item: string; code: string }[] }
export interface HomeListing { path: string; entries: HomeEntry[]; rough?: boolean }
export interface HomeText { path: string; content: string; version: string; aside?: HomeAside }
export interface HomeAsideTexts { before: string; after: string }

export const homeFilesApi = {
  /** The person's gesture: the shell signs this request, and only this one. */
  async unlock(): Promise<void> {
    setSession(await (await call('unlock', { method: 'POST', body: '{}', personGesture: true })).json() as HomeSession);
  },
  /** `quick`: a large folder may answer at once with `rough` entries, without their dates and sizes. */
  async list(path: string, signal?: AbortSignal, quick = false): Promise<HomeListing> {
    return (await call(at('list', path, quick ? '&quick=1' : ''), { signal })).json() as Promise<HomeListing>;
  },
  async search(path: string, q: string, signal?: AbortSignal): Promise<HomeEntry[]> {
    const res = await call(at('search', path, `&q=${encodeURIComponent(q)}`), { signal });
    return ((await res.json()) as { entries: HomeEntry[] }).entries;
  },
  async text(path: string, confirmed = false, signal?: AbortSignal): Promise<HomeText> {
    return (await call(at('content', path, confirmed ? '&confirmed=1' : ''), { signal })).json() as Promise<HomeText>;
  },
  async raw(path: string, signal?: AbortSignal): Promise<Blob> { return (await call(at('raw', path), { signal })).blob(); },
  /** Null where the system draws no picture of this file. */
  async thumbnail(path: string, signal?: AbortSignal): Promise<Blob | null> {
    const res = await call(at('thumbnail', path), { signal });
    return res.status === 204 ? null : res.blob();
  },
  /** The two texts of a save that was cut in half. */
  async aside(path: string, id: string, confirmed: boolean): Promise<HomeAsideTexts> {
    return (await call(at('aside', path, `&id=${id}${confirmed ? '&confirmed=1' : ''}`))).json() as Promise<HomeAsideTexts>;
  },
  dropAside: (path: string, id: string) => post<{ ok: boolean }>('drop-aside', { path, id }),
  save: (path: string, content: string, version: string) => post<{ version: string; aside?: HomeAside }>('content', { path, content, version }, 'PUT'),
  create: (path: string, kind: 'file' | 'folder') => post<{ path: string }>('create', { path, kind }),
  move: (from: string, to: string) => post<{ path: string }>('move', { from, to }),
  copy: (from: string, to: string) => post<{ path: string }>('copy', { from, to }),
  trash: (paths: string[]) => post<TrashOutcome>('trash', { paths }),
  restore: (ids: string[]) => post<{ failed: { item: string; code: string }[] }>('restore', { ids }),
  reveal: (path: string, open = false) => post<{ ok: boolean }>('reveal', { path, open }),
  permissionPanel: (panel: string) => post<{ ok: boolean }>('permission-panel', { panel }),
};

// ── Paths ──────────────────────────────────────────────────────────────────

const separatorOf = (path: string): string => (path.includes('\\') && !path.startsWith('/') ? '\\' : '/');
export const joinPath = (folder: string, name: string): string => {
  const sep = separatorOf(folder);
  return folder.endsWith(sep) ? folder + name : folder + sep + name;
};
export const nameOf = (path: string): string => path.slice(path.lastIndexOf(separatorOf(path)) + 1);
export const folderOf = (path: string): string => path.slice(0, Math.max(1, path.lastIndexOf(separatorOf(path))));
export const pathOf = (folder: string, entry: HomeEntry): string => joinPath(entry.folder ?? folder, entry.name);

/** The levels from the home folder down to `path`, the home folder first. */
export function levelsOf(home: string, path: string): { name: string; path: string }[] {
  const sep = separatorOf(home);
  const inside = path === home ? [] : path.slice(home.length + 1).split(sep).filter(Boolean);
  const levels = [{ name: '', path: home }];
  for (const name of inside) levels.push({ name, path: joinPath(levels.at(-1)!.path, name) });
  return levels;
}

/** The first free name after `name`: `notes 2.txt`, never a name that is taken. */
export function freeName(name: string, taken: ReadonlySet<string>, word = ''): string {
  if (!taken.has(name.toLowerCase())) return name;
  const dot = name.lastIndexOf('.');
  const [stem, ext] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ''];
  for (let n = 1; ; n++) {
    const next = `${stem}${word ? ` ${word}` : ''}${n > 1 || !word ? ` ${word ? n : n + 1}` : ''}${ext}`;
    if (!taken.has(next.toLowerCase())) return next;
  }
}

/** Where the selection of a rename ends: the extension is left out, as every file manager does. */
export const stemLength = (entry: Pick<HomeEntry, 'name' | 'kind'>): number => {
  const dot = entry.name.lastIndexOf('.');
  return entry.kind !== 'folder' && dot > 0 ? dot : entry.name.length;
};

// ── The list ───────────────────────────────────────────────────────────────

export type SortKey = 'name' | 'mtime' | 'size';
export interface Sort { key: SortKey; down: boolean }

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
/** Past this many names the collator is what the first drawing waits for. */
const COLLATE_MAX = 1_000;

/** The order the collator would give, as a plain string: no accents, no capitals, numbers as long as each other. */
function plainKey(name: string): string {
  const letters = /[^ -~]/.test(name) ? name.normalize('NFD').replace(/\p{M}/gu, '') : name;
  return letters.toLowerCase().replace(/\d+/g, (digits) => digits.padStart(12, '0'));
}

const rank = (entry: HomeEntry): number => (entry.kind === 'folder' ? 0 : 2) + (entry.name.startsWith('.') ? 1 : 0);

/**
 * Folders first and, in each group, the names that start with a dot last: they
 * are the system's and the tools', and a home folder holds dozens of them. A
 * folder has no size to be sorted by, so among folders that column falls back on the name.
 */
export function sortEntries(entries: readonly HomeEntry[], sort: Sort): HomeEntry[] {
  const sign = sort.down ? -1 : 1;
  // Long lists get their keys made once, and compared as they are; short ones the full rules of the language.
  const long = entries.length > COLLATE_MAX;
  const keyed = entries.map((entry) => ({ entry, rank: rank(entry), key: long ? plainKey(entry.name) : '' }));
  keyed.sort((a, b) => {
    if (a.rank !== b.rank) return a.rank - b.rank;
    const byValue = sort.key === 'name' || (sort.key === 'size' && a.entry.kind === 'folder') ? 0 : a.entry[sort.key] - b.entry[sort.key];
    if (byValue !== 0) return byValue * sign;
    const byName = a.key < b.key ? -1 : a.key > b.key ? 1 : collator.compare(a.entry.name, b.entry.name);
    return byName * (sort.key === 'name' ? sign : 1);
  });
  return keyed.map((k) => k.entry);
}

/** The rows of a list that are on the screen, with a margin so that a fast scroll finds them drawn. */
export function visibleRange(scrollTop: number, height: number, rowHeight: number, count: number, margin = 12): { from: number; to: number } {
  const from = Math.max(0, Math.floor(scrollTop / rowHeight) - margin);
  return { from: Math.min(from, count), to: Math.min(count, Math.ceil((scrollTop + height) / rowHeight) + margin) };
}

/** The row whose name starts with what was typed, from the current one on and then from the top. */
export function typedRow(entries: readonly HomeEntry[], typed: string, from: number): number {
  const wanted = typed.toLocaleLowerCase();
  for (let step = 0; step < entries.length; step++) {
    const index = (Math.max(0, from) + step) % entries.length;
    if (entries[index]!.name.toLocaleLowerCase().startsWith(wanted)) return index;
  }
  return -1;
}

/** Made once per language: a list builds these labels for every row it scrolls past, and making one costs more than using it. */
const made = new Map<string, { size: Intl.NumberFormat; sizeWithTenths: Intl.NumberFormat; time: Intl.DateTimeFormat; day: Intl.DateTimeFormat; dayOfAnotherYear: Intl.DateTimeFormat }>();
function formatsOf(locale: string) {
  let formats = made.get(locale);
  if (!formats) {
    formats = {
      size: new Intl.NumberFormat(locale, { maximumFractionDigits: 0 }),
      sizeWithTenths: new Intl.NumberFormat(locale, { maximumFractionDigits: 1 }),
      time: new Intl.DateTimeFormat(locale, { hour: '2-digit', minute: '2-digit' }),
      day: new Intl.DateTimeFormat(locale, { day: 'numeric', month: 'long' }),
      dayOfAnotherYear: new Intl.DateTimeFormat(locale, { day: 'numeric', month: 'short', year: 'numeric' }),
    };
    made.set(locale, formats);
  }
  return formats;
}

const UNITS = ['B', 'KB', 'MB', 'GB', 'TB'];
/** Thousands, as the file managers of macOS and Linux count. */
export function sizeLabel(bytes: number, locale: string): string {
  let value = bytes;
  let unit = 0;
  while (value >= 999.5 && unit < UNITS.length - 1) { value /= 1000; unit++; }
  const formats = formatsOf(locale);
  return `${(unit < 2 || value >= 100 ? formats.size : formats.sizeWithTenths).format(value)} ${UNITS[unit]}`;
}

/** Today and yesterday by name, this year without its number. */
export function whenLabel(mtime: number, now: number, locale: string, words: { today: string; yesterday: string }): string {
  const formats = formatsOf(locale);
  const date = new Date(mtime);
  const start = new Date(now).setHours(0, 0, 0, 0);
  const yesterday = new Date(start).setDate(new Date(start).getDate() - 1);
  if (mtime >= start && mtime < start + 86_400_000) return `${words.today}, ${formats.time.format(date)}`;
  if (mtime >= yesterday && mtime < start) return `${words.yesterday}, ${formats.time.format(date)}`;
  return (date.getFullYear() === new Date(now).getFullYear() ? formats.day : formats.dayOfAnotherYear).format(date);
}

/** Opens the page of the files on a folder, from anywhere in the app. */
export function openHomeFolder(path: string): void {
  try { localStorage.setItem(LAST_FOLDER, path); } catch { /* it opens on the home folder */ }
  window.dispatchEvent(new CustomEvent('topics:open-utility', { detail: { type: 'home-files' } }));
  window.dispatchEvent(new CustomEvent('topics:home-files-folder', { detail: { path } }));
}
/** A folder the person keeps among the places: in at the end, or out again. */
export const togglePin = (pinned: readonly string[], path: string): string[] =>
  pinned.includes(path) ? pinned.filter((p) => p !== path) : [...pinned, path];

/** Two places with the same name also say the folder they are in. */
export function placeLabels<T extends { path: string; label: string }>(places: readonly T[]): T[] {
  return places.map((place) => (places.some((p) => p !== place && p.label === place.label)
    ? { ...place, label: `${place.label} · ${nameOf(folderOf(place.path))}` } : place));
}

export const LAST_FOLDER = 'home-files:folder';

export function openHomeFile(path: string): void {
  window.dispatchEvent(new CustomEvent('topics:open-utility', { detail: { type: 'home-file', path } }));
}

/** A new chat with these files attached, ready for the question. Nothing is sent. */
export async function askAboutFiles(paths: string[]): Promise<void> {
  const files = await Promise.all(paths.map(async (path) => {
    const blob = await homeFilesApi.raw(path);
    return new File([blob], nameOf(path), { type: blob.type });
  }));
  const topicId = await new Promise<string | undefined>((opened) => {
    window.dispatchEvent(new CustomEvent('topics:new-chat', { detail: { opened } }));
  });
  if (!topicId) return;
  // Kept with the draft for a chat about to mount, and told to one already on the screen.
  await saveDraftAttachments(topicId, [], files);
  window.dispatchEvent(new CustomEvent('topics:seed-composer', { detail: { topicId, files } }));
}
