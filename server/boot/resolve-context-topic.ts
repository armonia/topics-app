import type { Database } from "bun:sqlite";
import type { Topic } from "../types";

export interface ResolveContextTopicDeps {
  db: Database;
  getTopicById: (id: string) => Topic | null;
  getTopicBySessionKey: (sessionKey: string) => Topic | null;
}

/**
 * Finds the topic that owns a browser context, without ever building the
 * whole topics table.
 *
 * A context id is either the 8-char sessionKey prefix, the full topic id (chat
 * panes, via `browserState?.contextId ?? topic.id`) or a stored
 * `browserState.contextId`. The old fallback was `loadTopics()` on every miss:
 * SELECT * over ~11k rows and ~98 MB of system_prompt plus every relation,
 * 88 ms warm / 820 ms cold, on the main thread at every navigation of a chat
 * pane. Here every step is indexed or reads only two narrow columns.
 *
 * Match order is the same as the old scan: full id, then browserState.contextId,
 * then id prefix.
 */
export function resolveContextTopic(deps: ResolveContextTopicDeps, contextId: string): Topic | null {
  const bySession = deps.getTopicBySessionKey("topic:" + contextId);
  if (bySession && bySession.id.slice(0, 8) === contextId) return bySession;

  const byId = deps.getTopicById(contextId);
  if (byId) return byId;

  const byState = findTopicIdByBrowserContextId(deps.db, contextId);
  if (byState) return deps.getTopicById(byState);

  // Only an 8-char id can be a prefix match; anything else would have hit above.
  if (contextId.length !== 8) return null;
  const byPrefix = deps.db
    .query(`SELECT id FROM topics WHERE substr(id, 1, 8) = ? LIMIT 1`)
    .get(contextId) as { id: string } | null;
  return byPrefix ? deps.getTopicById(byPrefix.id) : null;
}

/**
 * The `onNavigate` hook of the browser service: records the last URL on the
 * owning topic. It fires on every navigation, so it receives only the narrow
 * lookups it needs (no `loadTopics`) and writes the single `browser_state`
 * column instead of upserting the whole row, which would also race other
 * per-column writes on the same topic.
 */
export function createNavigatePersister(deps: {
  db: Database;
  ctx: Pick<ResolveContextTopicDeps, "getTopicById" | "getTopicBySessionKey"> & {
    setTopicBrowserState: (topicId: string, state: Topic["browserState"] | null) => void;
  };
}) {
  const { db, ctx } = deps;
  return (contextId: string, url: string, viewport: { width: number; height: number }): void => {
    try {
      const topic = resolveContextTopic({ db, getTopicById: ctx.getTopicById, getTopicBySessionKey: ctx.getTopicBySessionKey }, contextId);
      if (!topic) return; // temp or standalone context
      ctx.setTopicBrowserState(topic.id, { url, contextId, lastActiveAt: Date.now(), viewport });
    } catch (err) {
      console.warn(`[server] onNavigate persist failed for ${contextId}:`, (err as Error).message);
    }
  };
}

/**
 * Topic id whose stored `browserState.contextId` is `contextId`, reading only two columns.
 * json_valid guards json_extract: one malformed row would otherwise make the
 * query throw for every context id.
 */
export function findTopicIdByBrowserContextId(db: Database, contextId: string): string | null {
  const row = db
    .query(`SELECT id FROM topics WHERE browser_state IS NOT NULL AND json_valid(browser_state) AND json_extract(browser_state, '$.contextId') = ? LIMIT 1`)
    .get(contextId) as { id: string } | null;
  return row?.id ?? null;
}
