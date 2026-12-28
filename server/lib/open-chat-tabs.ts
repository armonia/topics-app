import type { Database } from "bun:sqlite";
import { PROJECT_PANES_PREFIX } from "../../shared/project-keys";

/**
 * The topic ids a saved layout shows as a chat tab: a live pane of the app
 * store (`pane-store-v2`), or an open chat of a project window
 * (`topics-project-panes-*`). A closed tab is in neither.
 * `null` when the layouts cannot be read: the caller must not take that as
 * "no tab is open".
 */
export function openChatTabTopicIds(db: Database): Set<string> | null {
  let rows: { key: string; value: string }[];
  try {
    rows = db
      .query("SELECT key, value FROM ui_state WHERE key = 'pane-store-v2' OR key LIKE ?")
      .all(`${PROJECT_PANES_PREFIX}%`) as { key: string; value: string }[];
  } catch {
    return null;
  }
  const ids = new Set<string>();
  for (const { value } of rows) {
    let layout: { openChatTopicIds?: unknown; panes?: unknown } | null;
    try { layout = JSON.parse(value); } catch { continue; }
    if (Array.isArray(layout?.openChatTopicIds)) {
      for (const id of layout.openChatTopicIds) if (typeof id === "string") ids.add(id);
    }
    if (layout?.panes && typeof layout.panes === "object") {
      for (const pane of Object.values(layout.panes) as ({ topicId?: unknown } | null)[]) {
        if (typeof pane?.topicId === "string") ids.add(pane.topicId);
      }
    }
  }
  return ids;
}
