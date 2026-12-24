/**
 * The channels under the projects, live: the server says when one moved
 * (`channels:changed`) and this window asks again for the ones it may see.
 *
 * The first frame reads the device: rows, names, times and «not connected» are
 * the last ones seen, so a reload draws the column whole and nothing blinks. What the
 * person has read is kept by the server under one key, the later reading of
 * each channel winning, so a channel read on the phone is read here too.
 */
import { useSyncExternalStore } from 'react';
import { channelsByProject, keepKnown, laterReads, newReads, readsOf, type ChannelReads, type SidebarChannel } from '../lib/channelColumn';
import { apiFetch } from '../lib/shell/net';
import { subscribeFrames, subscribeReconnect } from '../lib/wsFrameBus';
import type { ChannelColumn, ChannelColumnRow } from '../../../shared/channel-column';

const CACHE_KEY = 'topics-channel-column';
const FRONT_KEY = 'topics-channel-front';
const READS_KEY = 'channel-reads';
const READS_URL = `/api/ui-state/${READS_KEY}`; // PANE-01-ALLOWED: what was read, no pane state
const PROJECT_FRAMES = ['project:new', 'project:updated', 'project:archived', 'project:deleted'];

type ByProject = ReadonlyMap<string, SidebarChannel[]>;

function stored<T>(key: string, fallback: T): T {
  try { return (JSON.parse(localStorage.getItem(key) ?? 'null') as T | null) ?? fallback; } catch { return fallback; }
}
function store(key: string, value: unknown): void {
  try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* a full or closed storage: the next load starts from the server */ }
}

const seen = stored<{ rows?: ChannelColumnRow[]; reads?: unknown }>(CACHE_KEY, {});
let rows: ChannelColumnRow[] = Array.isArray(seen.rows) ? seen.rows : [];
let reads: ChannelReads = readsOf(seen.reads);
let front: string | null = stored<string | null>(FRONT_KEY, null);
let view: ByProject = channelsByProject(rows, reads);
/** The server's readings have arrived: only then can a channel be told as never seen. */
let readsKnown = false;
let wired = false;
const listeners = new Set<() => void>();

function announce(): void {
  view = channelsByProject(rows, reads);
  store(CACHE_KEY, { rows, reads });
  for (const listener of listeners) listener();
}

let writing: ReturnType<typeof setTimeout> | null = null;
function saveReads(more: ChannelReads): void {
  if (Object.keys(more).length === 0) return;
  reads = laterReads(reads, more);
  announce();
  if (writing) clearTimeout(writing);
  writing = setTimeout(() => {
    writing = null;
    void apiFetch(READS_URL, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(reads) }).catch(() => {});
  }, 300);
}

function adoptReads(value: unknown): void {
  const next = laterReads(reads, readsOf(value));
  if (JSON.stringify(next) === JSON.stringify(reads)) return;
  reads = next;
  announce();
}

async function readColumn(): Promise<void> {
  const res = await apiFetch('/api/agent-channels/column', { cache: 'no-store' }).catch(() => null);
  if (!res?.ok) return; // An older server or a dropped line: the rows already known stay.
  const body = await res.json().catch(() => null) as ChannelColumn | null;
  if (!Array.isArray(body?.rows)) return;
  const next = keepKnown(body.rows, rows);
  if (JSON.stringify(next) !== JSON.stringify(rows)) { rows = next; announce(); }
  if (readsKnown) saveReads(newReads(rows, reads));
}

async function readReads(): Promise<void> {
  const res = await apiFetch(READS_URL, { cache: 'no-store' }).catch(() => null);
  if (!res || (!res.ok && res.status !== 404)) return;
  if (res.ok) adoptReads((await res.json().catch(() => null) as { value?: unknown } | null)?.value);
  readsKnown = true;
}

const refresh = async () => { await readReads(); await readColumn(); };

let asking: ReturnType<typeof setTimeout> | null = null;
function soon(): void {
  if (asking) return;
  asking = setTimeout(() => { asking = null; void readColumn(); }, 150);
}

function wire(): void {
  if (wired) return;
  wired = true;
  subscribeFrames(soon, { types: ['channels:changed', ...PROJECT_FRAMES] });
  subscribeFrames((frame) => {
    const f = frame as { key?: string; value?: unknown };
    if (f.key === READS_KEY) adoptReads(f.value);
  }, { types: ['ui-state:updated'] });
  subscribeReconnect(() => { void refresh(); });
  void refresh();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  wire();
  return () => { listeners.delete(listener); };
}

/** The channels of each project, by its path. */
export function useProjectChannels(): ByProject {
  return useSyncExternalStore(subscribe, () => view, () => view);
}

export function projectChannelsNow(): ByProject { return view; }

/** The channel the reading tab shows. */
export function useChannelInFront(): string | null {
  return useSyncExternalStore(subscribe, () => front, () => front);
}

export function channelById(byProject: ByProject, chat: string | null): SidebarChannel | null {
  for (const list of byProject.values()) for (const channel of list) if (channel.chat === chat) return channel;
  return null;
}

/** Opens a channel to read, in the one reading tab. */
export function openChannel(chat: string): void {
  front = chat;
  store(FRONT_KEY, chat);
  for (const listener of listeners) listener();
  window.dispatchEvent(new CustomEvent('topics:open-utility', { detail: { type: 'channel' } }));
}

export function markChannelRead(channel: ChannelColumnRow): void {
  if (channel.last > (reads[channel.chat] ?? 0)) saveReads({ [channel.chat]: channel.last });
}

/** When the person last read it, as it stands now; null when never told. */
export function channelReadAt(chat: string): number | null { return reads[chat] ?? null; }
