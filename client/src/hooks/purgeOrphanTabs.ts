import { usePaneStore } from '../state/pane/store';
import type { Topic } from '../types';

/**
 * Drops from the pane store the tabs the validation removed. Those of chats
 * archived by somebody else (the server on its own, another client) are closed
 * like any tab first, so the history has them and reopening finds their place.
 */
export function purgeOrphanTabs(ids: readonly string[], topics: Record<string, Topic>): void {
  const { dispatch } = usePaneStore.getState();
  for (const id of ids) {
    const topic = topics[id];
    // The coordinator is archived by design: it leaves no history row.
    if (topic?.archived && !topic.isGlobalOrchestrator) closeTab(id, topic.name);
    dispatch({ type: 'PURGE_ORPHAN_PANE', payload: { id } });
  }
}

/** A no-op for a tab that is gone already: a close of the person left its own record. */
function closeTab(id: string, title: string): void {
  const { dispatch } = usePaneStore.getState();
  const groupOf = () => Object.entries(usePaneStore.getState().groups).find(([, g]) => g.paneIds.includes(id));
  if (!groupOf()) return;
  // The history row is read from the pane: it carries the chat's name. Said only
  // when it differs: a subscriber that draws at once comes back here before the
  // close, and repeating the same update would never let it get there.
  if (title && usePaneStore.getState().panes[id]?.title !== title) {
    dispatch({ type: 'UPDATE_PANE', payload: { id, updates: { title } } });
  }
  // Read again: the update above may have closed the tab already.
  const group = groupOf();
  if (group) dispatch({ type: 'CLOSE_PANE', payload: { id, groupId: group[0], groupIndex: group[1].paneIds.indexOf(id) } });
}
