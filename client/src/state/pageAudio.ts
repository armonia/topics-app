/**
 * WHICH BROWSER PAGE MAY BE HEARD, and which one is making a sound (MEDIA-07).
 *
 * A page an agent opened is muted until the person presses its speaker. The
 * choice belongs to the tab, not to the site: it ends when the page is born
 * again, and when the agent takes the tab to another site.
 *
 * Who opened a page is read from its name where the name says it
 * (`isAgentContextId`), so that no way of learning of the page can forget it. It
 * is written down here for the page of a chat, which the agent and the person
 * share: a tab of the layout carries no `openedBy`, and a page keeps its context
 * when it goes from the chat's window to the layout. `localStorage` so that the
 * other windows of the app hear of a choice, and a reload keeps it.
 *
 * What a page plays comes from whoever renders it: the shell for a native page
 * (its `topics:page-audio` event), the mirror for a page of the server
 * (`lib/mirrorAudio`). A page nobody reports on has no sound of its own here,
 * and no speaker.
 *
 * Eager on purpose: the agent's opening is announced on the socket before the
 * chunk that draws the page is asked for.
 */
import { useSyncExternalStore } from 'react';
import { isAgentContextId } from '../../../shared/task-tab-context';
import { isTauri } from '../lib/shell';
import { tauriInvoke } from '../lib/shell/tauri';
import { subscribeFrames } from '../lib/wsFrameBus';

interface PageRecord {
  agent?: true;
  origin?: string;
  /** The person's choice; absent = the page is as it was born. */
  on?: boolean;
  /** The person asked for another page here: theirs once it has arrived. */
  next?: PersonPage;
}

interface PersonPage {
  /** The shell's count of the page that was there (native views). */
  after: number;
  to: string;
  /** What the mirror showed then, and the site the agent's page was on. */
  was?: string;
  from?: string;
}

export interface PageAudio {
  muted: boolean;
  playing: boolean;
  /** It played while muted: there is a sound to turn on. */
  tried: boolean;
}

type PageSound = Omit<PageAudio, 'muted'>;
/** `page` numbers the document a native view committed last. */
type NativeSound = PageSound & { page?: number };

const KEY = 'topics:page-audio';
/** Far more pages than anybody keeps; the oldest go first. */
const MAX_RECORDS = 300;
/** A page that moves this soon after an agent's command was moved by it. */
const AGENT_MOVE_MS = 10_000;
/** The commands that can take a page elsewhere; the others only look at it. */
const MOVING_TOOLS = new Set([
  'browser_open', 'browser_act', 'browser_eval', 'browser_verify', 'browser_upload', 'browser_load_state', 'browser_import_chrome',
]);

let records = readRecords();
/** By the shell, all at once; by the mirrors of this document, one each. */
let native: ReadonlyMap<string, NativeSound> = new Map();
const mirrored = new Map<string, PageSound>();
/** The address each mirror of this document last rebuilt. */
const mirrorAt = new Map<string, string>();
/** When an agent last acted on a page. */
const acted = new Map<string, number>();
let shown: ReadonlyMap<string, PageAudio> = new Map();
const listeners = new Set<() => void>();

function readRecords(): Map<string, PageRecord> {
  try {
    return new Map(Object.entries(JSON.parse(localStorage.getItem(KEY) ?? '{}') as Record<string, PageRecord>));
  } catch {
    return new Map();
  }
}

function recordOf(contextId: string): PageRecord {
  return records.get(contextId) ?? (isAgentContextId(contextId) ? { agent: true } : {});
}

function mutedIn(record: PageRecord): boolean {
  return record.on === undefined ? !!record.agent : !record.on;
}

export function isPageMuted(contextId: string): boolean {
  return mutedIn(recordOf(contextId));
}

/** How a new view starts: what the person turned on was the page before it. */
export function isPageBornMuted(contextId: string): boolean {
  const record = recordOf(contextId);
  return !!record.agent || record.on === false;
}

function publish(): void {
  const heard = new Map([...native, ...mirrored]);
  const next = new Map<string, PageAudio>();
  let changed = heard.size !== shown.size;
  for (const [id, sound] of heard) {
    const muted = isPageMuted(id);
    const before = shown.get(id);
    const tried = muted && (sound.tried || sound.playing);
    if (before && before.muted === muted && before.playing === sound.playing && before.tried === tried) {
      next.set(id, before);
    } else {
      next.set(id, { muted, playing: sound.playing, tried });
      changed = true;
    }
  }
  if (!changed) return;
  shown = next;
  for (const listener of [...listeners]) listener();
}

function write(contextId: string, change: (record: PageRecord) => PageRecord): void {
  const before = recordOf(contextId);
  const after = change(before);
  if (before.agent === after.agent && before.origin === after.origin && before.on === after.on && before.next === after.next) return;
  records.delete(contextId);
  records.set(contextId, after);
  for (const oldest of records.keys()) {
    if (records.size <= MAX_RECORDS) break;
    records.delete(oldest);
  }
  try {
    localStorage.setItem(KEY, JSON.stringify(Object.fromEntries(records)));
  } catch { /* storage full or denied: the choice holds until a reload */ }
  if (mutedIn(before) !== mutedIn(after)) {
    if (isTauri) void tauriInvoke('browser_set_muted', { id: contextId, muted: mutedIn(after) }).catch(() => {});
    publish();
  }
}

function siteOf(url: string | undefined): string {
  try {
    const { origin } = new URL(url ?? '');
    return origin === 'null' ? '' : origin;
  } catch {
    return '';
  }
}

/** An agent opened this page, or took its own page somewhere else. */
export function noteAgentPage(contextId: string, url?: string): void {
  const origin = siteOf(url);
  write(contextId, (r) => ({
    agent: true,
    origin: origin || r.origin,
    on: origin && origin !== r.origin ? undefined : r.on,
  }));
}

/** Runs an agent's command on its page: where the page goes meanwhile is its doing. */
export async function asAgent<T>(contextId: string, tool: string, args: unknown, run: () => Promise<T>): Promise<T> {
  const url = (args as { url?: unknown } | null)?.url;
  // Before it loads: the other ways to another site are seen once they are there.
  if (tool === 'browser_open' && typeof url === 'string' && isAgentPage(contextId)) noteAgentPage(contextId, url);
  if (!MOVING_TOOLS.has(tool)) return run();
  noteAgentActing(contextId, true);
  try {
    return await run();
  } finally {
    noteAgentActing(contextId, false);
  }
}

/** An agent started or finished acting on a page. A viewer of a page of the
 *  server hears of it from the server (`agent_active`). */
export function noteAgentActing(contextId: string, active: boolean): void {
  // The next page to arrive may be the agent's: not the one the person asked for.
  if (active) write(contextId, (r) => ({ ...r, next: undefined }));
  acted.set(contextId, active ? Infinity : Date.now());
}

/** The socket that reports the agent died: the end of its command will not be
 *  heard. Only for one still acting, or the person's own next move would count
 *  as the agent's. */
export function noteAgentReportLost(contextId: string): void {
  if (acted.get(contextId) === Infinity) noteAgentActing(contextId, false);
}

/** Where a page is. An agent that clicked its way to another site is silent
 *  again until asked; the person who walks there keeps the sound on. */
export function notePagePlace(contextId: string, url: string, now = Date.now()): void {
  const origin = siteOf(url);
  if (!origin || !isAgentPage(contextId)) return;
  const byAgent = now - (acted.get(contextId) ?? -Infinity) < AGENT_MOVE_MS;
  write(contextId, (r) => ({ ...r, origin, on: byAgent && r.origin && r.origin !== origin ? undefined : r.on }));
}

export function isAgentPage(contextId: string): boolean {
  return !!recordOf(contextId).agent;
}

/** The person asked for a page under a context an agent had used. The agent's
 *  page is still there and playing: it stays as it is until theirs arrives. */
export function notePersonPage(contextId: string, url: string): void {
  if (!isAgentPage(contextId)) return;
  const after = native.get(contextId)?.page ?? 0;
  write(contextId, (r) => ({ ...r, next: { after, to: url, was: mirrorAt.get(contextId), from: r.origin } }));
}

function sameAddress(a: string, b: string): boolean {
  try {
    return new URL(a).href === new URL(b).href;
  } catch {
    return a === b;
  }
}

/** A mirror finished rebuilding a document: is it the one the person asked for? */
export function noteMirrorShows(contextId: string, url: string): void {
  mirrorAt.set(contextId, url);
  const next = recordOf(contextId).next;
  if (!next) return;
  const left = next.was ? url !== next.was : !!next.from && siteOf(url) !== next.from;
  if (left || sameAddress(url, next.to)) write(contextId, () => ({}));
}

/** `browser_open` answered. A page made anew is not the one the person had turned on. */
export function notePageBorn(contextId: string, answer?: unknown): void {
  if ((answer as { reused?: boolean } | null | undefined)?.reused) return;
  if (recordOf(contextId).on) write(contextId, (r) => ({ ...r, on: undefined }));
}

/** The speaker, and nothing else: no agent reaches this. */
export function togglePageAudio(contextId: string): void {
  const on = isPageMuted(contextId);
  write(contextId, (r) => ({ ...r, on, next: undefined }));
}

/** What a page rendered in this document plays; null when it is gone. */
export function reportPageSound(contextId: string, sound: PageSound | null): void {
  if (sound) mirrored.set(contextId, sound);
  else mirrored.delete(contextId);
  publish();
}

export function subscribePageAudio(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** Undefined = this page has no sound of its own here. */
export function usePageAudio(contextId: string | undefined): PageAudio | undefined {
  const read = () => (contextId ? shown.get(contextId) : undefined);
  return useSyncExternalStore(subscribePageAudio, read, read);
}

/** The pages of `contextIds` that can be heard right now, as one stable string. */
export function useAudiblePages(contextIds: readonly string[]): string[] {
  const read = () => contextIds.filter((id) => { const a = shown.get(id); return !!a?.playing && !a.muted; }).join('\n');
  const ids = useSyncExternalStore(subscribePageAudio, read, read);
  return ids ? ids.split('\n') : [];
}

// Not `browser:force-open`: it repeats one of these, or brings to the front a
// page that may be the person's.
subscribeFrames((frame) => {
  const { contextId, url } = frame as { contextId?: string; url?: string };
  if (contextId) noteAgentPage(contextId, url);
}, { types: ['browser:navigate', 'browser:open-task-tab', 'browser:open-near-pane', 'browser:file-sheet'] });

if (typeof window !== 'undefined') {
  window.addEventListener('storage', (e) => {
    if (e.key !== KEY) return;
    records = readRecords();
    publish();
  });
}

if (isTauri) {
  let told = false;
  const take = (states: unknown): void => {
    if (!Array.isArray(states)) return;
    native = new Map((states as Array<NativeSound & { id: string }>).map((s) => [s.id, { playing: s.playing, tried: s.tried, page: s.page }]));
    // The document the person asked for has replaced the agent's one.
    for (const [id, { page }] of native) {
      const next = records.get(id)?.next;
      if (next && (page ?? 0) > next.after) write(id, () => ({}));
    }
    publish();
  };
  window.addEventListener('topics:page-audio', (e) => {
    told = true;
    take((e as CustomEvent).detail);
  });
  // Asked once, for the pages older than this document. An answer that arrives
  // after the first event is the older of the two.
  void tauriInvoke('browser_audio_states')
    .then((states) => { if (!told) take(states); })
    .catch(() => { /* a shell from before the speaker: no page reports, none is drawn */ });
}

/** @internal Tests only: forget every page. */
export function __resetPageAudio(): void {
  records = readRecords();
  native = new Map();
  mirrored.clear();
  mirrorAt.clear();
  acted.clear();
  shown = new Map();
}
