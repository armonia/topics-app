import type { Topic } from '../types';

/**
 * The topics of a map as one array, built once per map.
 *
 * `Object.values(topics)` allocates a fresh array of every topic at each call. The
 * map is mostly archive (16,000 topics on the workspace this was measured on), and
 * the scans that read it run on every stream frame: the streaming-topics publish,
 * each project's work roll-up, the agents' action keys. On a 9.5-minute recording
 * of the real frames that was ~600 MB of short-lived arrays, about half of all the
 * renderer allocated, which WebKit collects late and the footprint carries.
 *
 * Keyed by the map's identity, like `agentTopicIds`: a topics map is replaced, never
 * edited in place, so a new map is a new entry and the old one goes with its map.
 * Read-only: callers iterate it, none may sort or push into it.
 */
const lists = new WeakMap<Record<string, Topic>, readonly Topic[]>();

export function topicList(topics: Record<string, Topic>): readonly Topic[] {
  let list = lists.get(topics);
  if (!list) {
    list = Object.values(topics);
    lists.set(topics, list);
  }
  return list;
}

/**
 * The topics by session key, built once per map. The agents' grouping looks up a
 * few keys on every stream frame; building the 16,000-entry map for that each time
 * was the next allocation after the copies above.
 */
const byKey = new WeakMap<Record<string, Topic>, ReadonlyMap<string, Topic>>();

export function topicsBySessionKey(topics: Record<string, Topic>): ReadonlyMap<string, Topic> {
  let map = byKey.get(topics);
  if (!map) {
    const built = new Map<string, Topic>();
    for (const t of topicList(topics)) if (t.sessionKey) built.set(t.sessionKey, t);
    byKey.set(topics, (map = built));
  }
  return map;
}
