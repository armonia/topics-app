import { usePaneStore } from '../state/pane/store';
import type { Topic } from '../types';

/**
 * The tabs of chats archived by somebody else (the server on its own, another
 * client) are closed like any tab, so the history has them and reopening finds
 * their place. A no-op for a tab that is gone already: a close of the person left
 * its own record.
 */
export function closeArchivedTabs(ids: readonly string[], topics: Record<string, Topic>): void {
  const { dispatch } = usePaneStore.getState();
  for (const id of ids) {
    const group = Object.entries(usePaneStore.getState().groups).find(([, g]) => g.paneIds.includes(id));
    if (!group) continue;
    // The history row is read from the pane: it carries the chat's name.
    dispatch({ type: 'UPDATE_PANE', payload: { id, updates: { title: topics[id]?.name } } });
    dispatch({ type: 'CLOSE_PANE', payload: { id, groupId: group[0], groupIndex: group[1].paneIds.indexOf(id) } });
  }
}
