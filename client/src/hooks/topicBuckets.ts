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
 *  - the archived half comes later (`GET /api/topics?archived=1`, in idle or
 *    when a surface asks for it) and is NOT cached: nothing draws it on the
 *    first frame, and its 1,535 rows were 99% of the 5 MiB localStorage quota.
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
import type { ThrottledWriter } from '../lib/throttledLocalWrite';

/** The live topics, as the first frame reads them. */
export const LIVE_CACHE_KEY = 'topics-cache';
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

/**
 * The cache as the first frame reads it. Each entry goes where its flag says:
 * a `topics-cache` written before the split still carries archived topics, and
 * they land in the archived half, as they always did.
 */
export function readTopicCaches(storage: Pick<Storage, 'getItem'>): TopicBuckets {
  let out = emptyBuckets();
  const map = parseMap(storage.getItem(LIVE_CACHE_KEY));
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
  if (!liveKnown && Object.keys(next.live).length === 0) return;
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
