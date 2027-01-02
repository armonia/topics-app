/**
 * WHAT A WINDOW NEEDS OF THE CHATS IT DOES NOT HOLD (ARCHIVE-BOOT-01).
 *
 * The archive is most of the topics (19,535 of 20,152 on 2 January 2027) and a
 * window that holds it pays for it at every topic change. So it holds a sample,
 * and whoever needs more says so here, in one of two ways:
 *
 *  - by NAME: an open tab, a pin, a lit chat, the chat of a card. Those ids (or
 *    session keys) are asked to the server and kept while somebody names them;
 *  - the WHOLE archive: a search, a mention, the archived rows. It is loaded when
 *    the first one asks and let go `ARCHIVE_KEEP_MS` after the last one closes.
 *
 * `useTopics` is the one that loads and holds (`attachArchive`, `neededTopics`).
 */
import { useEffect, useState, useSyncExternalStore } from 'react';
import { topicsRetryDelayMs } from '../hooks/topicsRetry';
import { getBrowserContextFromPaneId, isUUIDLike } from './pane/adapters/paneConfig';

/** How long the whole archive outlives the last search: the next one finds it ready. */
const ARCHIVE_KEEP_MS = 120_000;
/** Past this wait, whoever asked says it is still looking. */
const ARCHIVE_SLOW_MS = 300;

// ── By name ─────────────────────────────────────────────────────────────────

const named = new Map<object, readonly string[]>();
const namedListeners = new Set<() => void>();
let union: ReadonlySet<string> = new Set();

function renamed(): void {
  const next = new Set<string>();
  for (const names of named.values()) for (const name of names) next.add(name);
  const same = next.size === union.size && [...next].every((name) => union.has(name));
  if (same) return;
  union = next;
  for (const fn of [...namedListeners]) fn();
}

/** The ids and session keys somebody on screen is naming now. */
export function neededTopics(): ReadonlySet<string> {
  return union;
}

export function subscribeNeededTopics(fn: () => void): () => void {
  namedListeners.add(fn);
  return () => { namedListeners.delete(fn); };
}

/** Names these chats, by id or by session key, for as long as the caller is mounted. */
export function useNeedTopics(names: Iterable<string | null | undefined>): void {
  const key = [...new Set([...names].filter((n): n is string => !!n))].sort().join(',');
  const [owner] = useState(() => ({}));
  useEffect(() => {
    if (!key) return;
    named.set(owner, key.split(','));
    renamed();
    return () => { named.delete(owner); renamed(); };
  }, [key, owner]);
}

/** The chats open panes stand for: their own tab, a tab inside a project, or the browser of a chat. */
export function topicsOfPanes(paneIds: Iterable<string>): string[] {
  const out: string[] = [];
  for (const id of paneIds) {
    const topicId = id.startsWith('chat:') ? id.slice('chat:'.length) : getBrowserContextFromPaneId(id) ?? id;
    if (isUUIDLike(topicId)) out.push(topicId);
  }
  return out;
}

// ── The whole archive ───────────────────────────────────────────────────────

interface ArchiveHolder {
  /** Reads the whole archive into the window, and answers once it is drawn; `false` when it did not arrive. */
  load: () => Promise<boolean>;
  /** Lets go of all of it but the sample and the chats somebody names. */
  drop: () => void;
}
type Phase = 'out' | 'loading' | 'in';

let holder: ArchiveHolder | null = null;
let askers = 0;
let phase: Phase = 'out';
let timer: ReturnType<typeof setTimeout> | null = null;
let keepMs = ARCHIVE_KEEP_MS;
const phaseListeners = new Set<() => void>();

function setPhase(next: Phase): void {
  if (phase === next) return;
  phase = next;
  for (const fn of [...phaseListeners]) fn();
}

function later(fn: () => void, ms: number): void {
  if (timer) clearTimeout(timer);
  timer = setTimeout(() => { timer = null; fn(); }, ms);
}

/** One loading at a time; a failed one is tried again while somebody is asking. */
async function load(attempt = 0): Promise<void> {
  const by = holder;
  if (!by) return;
  setPhase('loading');
  const arrived = await by.load();
  if (holder !== by) return;
  if (arrived) {
    setPhase('in');
    if (askers === 0) letGo();
  } else if (askers > 0) {
    later(() => { void load(attempt + 1); }, topicsRetryDelayMs(attempt));
  } else {
    setPhase('out');
  }
}

function letGo(): void {
  later(() => { setPhase('out'); holder?.drop(); }, keepMs);
}

function ask(): () => void {
  askers++;
  if (phase === 'in' && timer) { clearTimeout(timer); timer = null; }
  if (phase === 'out') void load();
  return () => {
    askers--;
    if (askers > 0) return;
    if (phase === 'in') letGo();
    // A retry nobody waits for any more: a loading still travelling ends by itself.
    else if (timer) { clearTimeout(timer); timer = null; setPhase('out'); }
  };
}

/** Who loads and holds the topics of this window. */
export function attachArchive(next: ArchiveHolder): () => void {
  holder = next;
  if (askers > 0) void load();
  return () => {
    if (holder !== next) return;
    holder = null;
    if (timer) { clearTimeout(timer); timer = null; }
    setPhase('out');
  };
}

const subscribePhase = (fn: () => void) => { phaseListeners.add(fn); return () => { phaseListeners.delete(fn); }; };
const readPhase = () => phase;

export interface ArchiveWait {
  /** The archive is not here yet: an empty list is not an answer. */
  pending: boolean;
  /** And it has been long enough to say so. */
  slow: boolean;
}

/** Asks for the whole archive while `wanted`, and says whether it is still on its way. */
export function useArchive(wanted: boolean): ArchiveWait {
  useEffect(() => (wanted ? ask() : undefined), [wanted]);
  const now = useSyncExternalStore(subscribePhase, readPhase, readPhase);
  // Before the effect has asked, the phase still says «out».
  const pending = wanted && holder !== null && now !== 'in';
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    if (!pending) return;
    const wait = setTimeout(() => setSlow(true), ARCHIVE_SLOW_MS);
    return () => { clearTimeout(wait); setSlow(false); };
  }, [pending]);
  return { pending, slow: pending && slow };
}

/** @knipignore Tests only: a shorter stay, and a clean start. */
export function __resetTopicNeeds(keep: number = ARCHIVE_KEEP_MS): void {
  named.clear();
  union = new Set();
  holder = null;
  askers = 0;
  if (timer) clearTimeout(timer);
  timer = null;
  keepMs = keep;
  phase = 'out';
}
