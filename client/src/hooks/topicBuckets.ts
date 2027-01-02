/**
 * The topics map in two halves: the LIVE topics and the ARCHIVED ones.
 *
 * WHY TWO. On 2026-09-05 the workspace of the person using the app held 1,554
 * topics, 1,535 of them archived. The boot payload carried all of them (872 KB,
 * 1.4 s on a loaded machine) for the 19 the sidebar draws, and `topics-cache`
 * rewrote all 872 KB into the WebKit localStorage journal on every change of
 * any topic - the journal had reached 5 GB. So:
 *
 *  - the live half is the boot list (`GET /api/topics`) and `topics-cache`;
 *  - the archived half comes later and is NOT cached: nothing draws it on the
 *    first frame, and its 1,535 rows were 99% of the 5 MiB localStorage quota.
 *    It is a sample (`sweepArchive`) plus the chats somebody names, and the whole
 *    archive only while a surface searches it (`state/topicNeeds.ts`).
 *    The copy an earlier build left under `topics-archived-cache` is removed
 *    once (see `useTopics`).
 *
 * Consumers still read ONE map (`mergeBuckets`): a topic is a topic wherever it
 * sits. What this module guarantees is IDENTITY: every operation returns the
 * same bucket object when that bucket did not change, so the cache writer can
 * key its "did anything change" on `!==` and never serialise the archive to
 * find out it was identical. See `persistBuckets` and STORAGE-WAL-01.
 */
import type { Topic } from '../types';
import { createThrottledLocalWriter, type ThrottledWriter, type ThrottledWriterOptions, type WriterStorage } from '../lib/throttledLocalWrite';

/** The live topics, as the first frame reads them. */
export const LIVE_CACHE_KEY = 'topics-cache';
/** The live topics that differ from the full copy above, and the ids gone from it. */
export const LIVE_DELTA_KEY = 'topics-cache-delta';
/**
 * Once a minute, after an immediate first write. Measured on 30/12/2026: with
 * agents at work every 2 s window carried a real change, and 41 rewrites of a
 * 1.2 MB `topics-cache` were 57% of a 710 MB journal. Page hide still flushes.
 */
export const TOPICS_CACHE_WINDOW_MS = 60_000;
/** Past this share of the whole map, the delta is folded into a new full copy. */
const DELTA_MAX_SHARE = 0.2;
/** Legacy: the archived topics were cached here until the cache was dropped. Only removed now. */
export const ARCHIVED_CACHE_KEY = 'topics-archived-cache';

export interface TopicBuckets {
  live: Record<string, Topic>;
  archived: Record<string, Topic>;
}

/** Which halves the server has answered for at least once. Before that, an
 *  EMPTY bucket is "not loaded yet", not "there are none", and must not be
 *  written over a cache that may hold the truth. */
export interface BucketsKnown {
  live: boolean;
  archived: boolean;
}

export function emptyBuckets(): TopicBuckets {
  return { live: {}, archived: {} };
}

/** The whole map as consumers read it: one lookup, both halves. */
export function mergeBuckets(b: TopicBuckets): Record<string, Topic> {
  return { ...b.archived, ...b.live };
}

/**
 * Put each topic in the bucket its flag says, and out of the other one.
 * Returns the SAME object when nothing changed, and keeps the identity of a
 * bucket no topic entered or left.
 */
export function upsertTopics(b: TopicBuckets, topics: Iterable<Topic>): TopicBuckets {
  let live: Record<string, Topic> | null = null;
  let archived: Record<string, Topic> | null = null;
  for (const topic of topics) {
    if (topic.archived) {
      archived ??= { ...b.archived };
      archived[topic.id] = topic;
      if (topic.id in b.live) {
        live ??= { ...b.live };
        delete live[topic.id];
      }
    } else {
      live ??= { ...b.live };
      live[topic.id] = topic;
      if (topic.id in b.archived) {
        archived ??= { ...b.archived };
        delete archived[topic.id];
      }
    }
  }
  if (!live && !archived) return b;
  return { live: live ?? b.live, archived: archived ?? b.archived };
}

/** A chat deleted for good leaves both halves. */
export function removeTopic(b: TopicBuckets, id: string): TopicBuckets {
  if (!(id in b.live) && !(id in b.archived)) return b;
  const live = { ...b.live };
  const archived = { ...b.archived };
  delete live[id];
  delete archived[id];
  return { live: id in b.live ? live : b.live, archived: id in b.archived ? archived : b.archived };
}

/**
 * The live list came back from the server: it IS the live bucket now. A topic
 * it carries leaves the archive (reopened on another device); the archive is
 * otherwise untouched, identity included.
 */
export function replaceLive(b: TopicBuckets, live: Record<string, Topic>): TopicBuckets {
  let archived: Record<string, Topic> | null = null;
  for (const id of Object.keys(live)) {
    if (id in b.archived) {
      archived ??= { ...b.archived };
      delete archived[id];
    }
  }
  return { live, archived: archived ?? b.archived };
}

/**
 * The ids that were live and are in neither half of the fresh list: archived
 * on another device while this one was disconnected, or deleted. Somebody has
 * to ask the server which - `GET /api/topics/:id` says.
 */
export function vanishedFrom(b: TopicBuckets, live: Record<string, Topic>): string[] {
  return Object.keys(b.live).filter((id) => !(id in live) && !(id in b.archived));
}

/** The archive came back from the server: it IS the archived bucket now, and
 *  an id it carries leaves the live bucket. */
export function replaceArchived(b: TopicBuckets, archived: Record<string, Topic>): TopicBuckets {
  let live: Record<string, Topic> | null = null;
  for (const id of Object.keys(archived)) {
    if (id in b.live) {
      live ??= { ...b.live };
      delete live[id];
    }
  }
  return { live: live ?? b.live, archived };
}

/** Closed chats the sample keeps of a folder, as the server does (`topics/list.rs`). */
const SAMPLE_PER_FOLDER = 4;

/**
 * The archive without what nobody needs: of each folder its latest chat and the
 * latest that no agent started, plus the chats `needed` names by id or session
 * key. Every folder stays, so what reads the projects out of the topics finds the
 * same ones with the archive in or out.
 */
export function sweepArchive(b: TopicBuckets, needed: ReadonlySet<string>): TopicBuckets {
  const latest = Object.values(b.archived).sort((x, y) => (y.updatedAt ?? '').localeCompare(x.updatedAt ?? ''));
  const taken = new Map<string, number>();
  const archived: Record<string, Topic> = {};
  let kept = 0;
  for (const topic of latest) {
    const folder = topic.projectPath ?? '';
    const own = taken.get(folder);
    const count = (own ?? 0) + (topic.subagentOf ? 0 : 1);
    taken.set(folder, count);
    const sampled = topic.subagentOf ? own === undefined : count <= SAMPLE_PER_FOLDER;
    if (!sampled && !needed.has(topic.id) && !needed.has(topic.sessionKey)) continue;
    archived[topic.id] = topic;
    kept++;
  }
  return kept === latest.length ? b : { live: b.live, archived };
}

/**
 * A list just put in place of `prev`, except on `ids`: the server announced
 * those after the list was asked for, so the copy `prev` holds is the newer one.
 */
export function keepAnnounced(fresh: TopicBuckets, prev: TopicBuckets, ids: readonly string[]): TopicBuckets {
  return upsertTopics(fresh, ids.flatMap((id) => prev.live[id] ?? prev.archived[id] ?? []));
}

function parseMap(raw: string | null): Record<string, Topic> | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, Topic>;
  } catch { /* a cache is a hint, never an error */ }
  return null;
}

interface Delta { set: Record<string, Topic>; gone: string[] }

/** The full copy with the delta on top: the live topics as last written. */
function readLiveMap(storage: Pick<Storage, 'getItem'>): Record<string, Topic> | null {
  const map = parseMap(storage.getItem(LIVE_CACHE_KEY));
  if (!map) return null;
  const delta = parseMap(storage.getItem(LIVE_DELTA_KEY)) as Partial<Delta> | null;
  if (!delta) return map;
  Object.assign(map, delta.set);
  for (const id of delta.gone ?? []) delete map[id];
  return map;
}

/**
 * Store the live map as "what changed since the full copy". The full copy is
 * read back from storage, not remembered: other windows write the same keys.
 */
function storeLiveMap(storage: WriterStorage, json: string): void {
  const base = parseMap(storage.getItem(LIVE_CACHE_KEY));
  if (base) {
    const next = JSON.parse(json) as Record<string, Topic>;
    const delta: Delta = { set: {}, gone: Object.keys(base).filter((id) => !(id in next)) };
    for (const [id, topic] of Object.entries(next)) {
      if (JSON.stringify(base[id]) !== JSON.stringify(topic)) delta.set[id] = topic;
    }
    const out = JSON.stringify(delta);
    if (out.length <= json.length * DELTA_MAX_SHARE) {
      if (storage.getItem(LIVE_DELTA_KEY) !== out) storage.setItem(LIVE_DELTA_KEY, out);
      return;
    }
  }
  // Delta emptied first: if the full write fails, an older copy stays, never a mixed one.
  if (storage.getItem(LIVE_DELTA_KEY) !== null) storage.setItem(LIVE_DELTA_KEY, '{}');
  storage.setItem(LIVE_CACHE_KEY, json);
}

/** The writer of the live topics cache. The options are for the tests. */
export function createTopicsCacheWriter(
  opts: Pick<ThrottledWriterOptions, 'storage' | 'schedule' | 'cancel'> = {},
): ThrottledWriter {
  return createThrottledLocalWriter({
    ...opts,
    key: LIVE_CACHE_KEY,
    debounceMs: TOPICS_CACHE_WINDOW_MS,
    firstWriteImmediate: true,
    store: storeLiveMap,
  });
}

/**
 * The cache as the first frame reads it. Each entry goes where its flag says:
 * a `topics-cache` written before the split still carries archived topics, and
 * they land in the archived half, as they always did.
 */
export function readTopicCaches(storage: Pick<Storage, 'getItem'>): TopicBuckets {
  let out = emptyBuckets();
  const map = readLiveMap(storage);
  if (map) out = upsertTopics(out, Object.values(map));
  return out;
}

/**
 * Write the live half when it changed. `prev` is the buckets the last write saw
 * (`null` on the first frame). An empty live half the server has not answered
 * for is skipped: it is "not loaded", not "none".
 */
export function persistBuckets(
  prev: TopicBuckets | null,
  next: TopicBuckets,
  writer: ThrottledWriter,
  liveKnown: boolean,
): void {
  if (prev && prev.live === next.live) return;
  // The first frame is what was just read from the cache: writing it back would
  // spend the immediate write, and leave the server's answer waiting a window.
  if (!liveKnown && (!prev || Object.keys(next.live).length === 0)) return;
  const map = next.live;
  writer.write(() => JSON.stringify(map));
}

/**
 * What ONE topic looks like in the LIST. `GET /api/topics/:id` answers whole -
 * prompt and browser state included - and the map (and its cache) must not
 * grow those fields one lookup at a time; the flag is what a list keeps.
 */
export function toListShape(topic: Topic): Topic {
  const { systemPrompt, browserState: _browserState, ...rest } = topic;
  return systemPrompt ? { ...rest, hasSystemPrompt: true } : rest;
}
