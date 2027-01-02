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
const lists = new WeakMap<object, readonly unknown[]>();

export function topicList<T = Topic>(topics: Record<string, T>): readonly T[] {
  let list = lists.get(topics) as readonly T[] | undefined;
  if (!list) {
    list = Object.values(topics);
    lists.set(topics, list);
  }
  return list;
}

/**
 * Session key -> topic id, kept from one map to the next. A topic change is a new
 * map with the same keys, and an index of 16,000 entries is 3.4 MB in WebKit (a
 * Map past 16,384 entries costs five times one below): rebuilt per change, 118 of
 * them (402 MB) sat in a 40-minute-old window waiting for a full collection. The
 * keys are checked in place, which allocates nothing, and the index is built again
 * only when a topic came, went or changed key.
 */
let idByKey: ReadonlyMap<string, string> = new Map();
let indexedTopics: WeakRef<Record<string, Topic>> | null = null;

function sameKeys(topics: Record<string, Topic>): boolean {
  let keyed = 0;
  for (const t of topicList(topics)) {
    if (!t.sessionKey) continue;
    if (idByKey.get(t.sessionKey) !== t.id) return false;
    keyed++;
  }
  return keyed === idByKey.size;
}

/** The topic with this session key, or undefined. */
export function topicBySessionKey(topics: Record<string, Topic>, sessionKey: string): Topic | undefined {
  if (indexedTopics?.deref() !== topics) {
    if (!sameKeys(topics)) {
      const built = new Map<string, string>();
      for (const t of topicList(topics)) if (t.sessionKey) built.set(t.sessionKey, t.id);
      idByKey = built;
    }
    indexedTopics = new WeakRef(topics);
  }
  const id = idByKey.get(sessionKey);
  return id === undefined ? undefined : topics[id];
}
