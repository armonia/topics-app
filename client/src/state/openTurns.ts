/**
 * THE CHATS WITH A TURN OPEN, as one set.
 *
 * Two sources say it: this window's live stream and the server's registry. They
 * hear of the same turn a moment apart, so its start and its end changed one set
 * and then the other, and whoever held both redrew twice for one fact. Every
 * list, rollup and glyph asks only «in either?», and those are the tab bar and
 * the whole sidebar: about 1,600 components each time.
 *
 * The same object comes back until a chat enters or leaves the union.
 */
interface StreamSets { liveStreamTopics: ReadonlySet<string>; hydratedStreamTopics: ReadonlySet<string> }

let from: StreamSets | null = null;
let union: ReadonlySet<string> = new Set();

export function openTurnTopics(s: StreamSets): ReadonlySet<string> {
  if (from && from.liveStreamTopics === s.liveStreamTopics && from.hydratedStreamTopics === s.hydratedStreamTopics) return union;
  from = { liveStreamTopics: s.liveStreamTopics, hydratedStreamTopics: s.hydratedStreamTopics };
  const next = new Set([...s.liveStreamTopics, ...s.hydratedStreamTopics]);
  if (next.size !== union.size || [...next].some((id) => !union.has(id))) union = next;
  return union;
}
